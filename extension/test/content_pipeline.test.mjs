import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createNetTapHandle, executeFollowupTurn, executeWorkerJob, waitForCompletion } from "../dist/lib/contentPipeline.mjs";
import { computeSha256Hex } from "../dist/lib/delimiter.mjs";
import { DefaultDomAdapter, isGeminiUiChipText } from "../dist/lib/domAdapter.mjs";
import { createWrbParseState, feedProcessSessionChunk } from "../dist/lib/netTap.mjs";

function createGeminiStyleDom(lang = "vi") {
  const sendLabel = lang === "vi" ? "Gửi tin nhắn" : "Send message";
  const stopLabel = lang === "vi" ? "Dừng phản hồi" : "Stop response";
  const dom = new JSDOM(
    `<!DOCTYPE html>
    <html>
      <body>
        <main>
          <infinite-scroller class="chat-history"></infinite-scroller>
          <div class="input-area-container">
            <rich-textarea>
              <div class="ql-editor" contenteditable="true" role="textbox"></div>
            </rich-textarea>
            <button class="send-button" aria-label="${sendLabel}" disabled type="button">Send</button>
          </div>
        </main>
      </body>
    </html>`,
    { url: "https://gemini.google.com/app" }
  );
  if (!dom.window.DataTransfer) {
    dom.window.DataTransfer = class {
      constructor() {
        this._files = [];
        this.items = { add: (file) => this._files.push(file) };
      }
      get files() {
        return this._files;
      }
    };
  }
  if (!dom.window.ClipboardEvent) {
    dom.window.ClipboardEvent = class extends dom.window.Event {
      constructor(type, init = {}) {
        super(type, init);
        this.clipboardData = init.clipboardData ?? null;
      }
    };
  }
  return { dom, stopLabel };
}

test("Gemini Web EN/VI DOM: paste file fallback, Angular change-detection enable, 3-signal detector, no false alert in code", async () => {
  const { dom, stopLabel } = createGeminiStyleDom("vi");
  const doc = dom.window.document;
  const editor = doc.querySelector("rich-textarea .ql-editor");
  const submitBtn = doc.querySelector("button.send-button");
  const history = doc.querySelector("infinite-scroller.chat-history");

  let pastedFiles = 0;
  editor.addEventListener("paste", (evt) => {
    pastedFiles = evt.clipboardData?.files?.length ?? 0;
  });

  // Simulate Angular enabling Send button 60ms after input event
  editor.addEventListener("input", () => {
    setTimeout(() => {
      submitBtn.removeAttribute("disabled");
    }, 60);
  });

  submitBtn.addEventListener("click", () => {
    const stopBtn = doc.createElement("button");
    stopBtn.className = "send-button stop";
    stopBtn.setAttribute("aria-label", stopLabel);
    doc.body.appendChild(stopBtn);

    const mr = doc.createElement("model-response");
    const mc = doc.createElement("message-content");
    mr.appendChild(mc);
    history.appendChild(mr);

    setTimeout(() => {
      // Response text mentions rate-limit/turnstile inside code — MUST NOT trigger false SLOT_ALERT!
      mc.textContent = `<blindbox_out job_id="job_gem_1" nonce="bbx_12345678">
const note = "too many requests and cf-turnstile handled safely";
</blindbox_out>
<blindbox_summary nonce="bbx_12345678">
- Analyzed on Gemini VI DOM
</blindbox_summary>`;
      stopBtn.remove();
    }, 80);
  });

  const res = await executeWorkerJob(
    {
      type: "DISPATCH_JOB",
      slot_id: "slot_worker_01",
      job_id: "job_gem_1",
      instruction_path: ".blindbox/jobs/job_gem_1/instruction.md",
      instruction_text: "Analyze src/sample.ts",
      context_files: ["src/sample.ts", "assets/ui.png"],
      context_payloads: [
        {
          path: "src/sample.ts",
          content_base64: Buffer.from("export const x = 1;\n").toString("base64"),
        },
        {
          path: "assets/ui.png",
          content_base64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]).toString("base64"),
        },
      ],
      drive_refs: [],
      delimiter_nonce: "bbx_12345678",
      target_url: "https://gemini.google.com/app",
    },
    {
      win: dom.window,
      debounceMs: 100,
      malformedGraceMs: 400,
      pollIntervalMs: 20,
      timeoutMs: 3000,
    }
  );

  assert.equal(pastedFiles, 1);
  assert.equal(res.ok, true);
  assert.equal(res.artifact, 'const note = "too many requests and cf-turnstile handled safely";');
  assert.equal(res.checksum_sha256, await computeSha256Hex(res.artifact));
});

test("CompletionDetector fails fast with FORMAT_ERROR when stream finishes without delimiter tags", async () => {
  const { dom } = createGeminiStyleDom("en");
  const doc = dom.window.document;
  const editor = doc.querySelector("rich-textarea .ql-editor");
  const submitBtn = doc.querySelector("button.send-button");
  const history = doc.querySelector("infinite-scroller.chat-history");

  editor.addEventListener("input", () => submitBtn.removeAttribute("disabled"));
  submitBtn.addEventListener("click", () => {
    const mr = doc.createElement("model-response");
    const mc = doc.createElement("message-content");
    mc.textContent = "Here is an unformatted answer without XML tags.";
    mr.appendChild(mc);
    history.appendChild(mr);
  });

  const start = Date.now();
  const res = await executeWorkerJob(
    {
      type: "DISPATCH_JOB",
      slot_id: "slot_worker_01",
      job_id: "job_bad_fmt",
      instruction_path: "x",
      instruction_text: "Analyze",
      context_files: [],
      context_payloads: [],
      drive_refs: [],
      delimiter_nonce: "bbx_99887766",
      target_url: "https://gemini.google.com/app",
    },
    {
      win: dom.window,
      debounceMs: 60,
      malformedGraceMs: 120,
      pollIntervalMs: 20,
      timeoutMs: 10_000,
    }
  );

  assert.equal(res.ok, false);
  assert.equal(res.error_code, "FORMAT_ERROR");
  assert.ok(Date.now() - start < 2000);
});

test("NEEDS_HUMAN challenge in alert banner triggers immediate alert without bypass", async () => {
  const { dom } = createGeminiStyleDom("en");
  const doc = dom.window.document;
  const challenge = doc.createElement("div");
  challenge.setAttribute("data-blindbox-alert", "NEEDS_HUMAN");
  challenge.textContent = "Verify you are human";
  doc.body.appendChild(challenge);

  const res = await executeWorkerJob(
    {
      type: "DISPATCH_JOB",
      slot_id: "slot_worker_01",
      job_id: "job_p3_captcha",
      instruction_path: "x",
      instruction_text: "Analyze",
      context_files: [],
      context_payloads: [],
      drive_refs: [],
      delimiter_nonce: "bbx_a1b2c3d4",
      target_url: "https://gemini.google.com/app",
    },
    {
      win: dom.window,
      debounceMs: 50,
      pollIntervalMs: 20,
      timeoutMs: 1000,
    }
  );

  assert.equal(res.ok, false);
  assert.equal(res.alert_reason, "NEEDS_HUMAN");
});

test("executeFollowupTurn ignores prior response and resolves only on new turn output", async () => {
  const { dom } = createGeminiStyleDom("en");
  const doc = dom.window.document;
  const editor = doc.querySelector("rich-textarea .ql-editor");
  const submitBtn = doc.querySelector("button.send-button");
  const history = doc.querySelector("infinite-scroller.chat-history");

  // Previous turn already in DOM
  const prevMr = doc.createElement("model-response");
  const prevMc = doc.createElement("message-content");
  prevMc.textContent = `<blindbox_request job_id="job_mt" nonce="bbx_turn1"><read_file path="a.ts" /></blindbox_request>`;
  prevMr.appendChild(prevMc);
  history.appendChild(prevMr);

  editor.addEventListener("input", () => {
    setTimeout(() => submitBtn.removeAttribute("disabled"), 30);
  });

  submitBtn.addEventListener("click", () => {
    setTimeout(() => {
      const mr2 = doc.createElement("model-response");
      const mc2 = doc.createElement("message-content");
      mc2.textContent = `<blindbox_ops job_id="job_mt" nonce="bbx_turn2">
<file_write path="a.ts" op="update">
export const v = 2;
</file_write>
</blindbox_ops>
<blindbox_summary nonce="bbx_turn2">
- Updated a.ts cleanly
</blindbox_summary>`;
      mr2.appendChild(mc2);
      history.appendChild(mr2);
    }, 60);
  });

  const res = await executeFollowupTurn(
    {
      type: "FOLLOWUP_PROMPT",
      slot_id: "slot_worker_01",
      job_id: "job_mt",
      prompt_text: "[REQUESTED CONTEXT]\n---\nFILE: a.ts\nexport const v = 1;",
      delimiter_nonce: "bbx_turn2",
      turn_index: 2,
    },
    {
      win: dom.window,
      debounceMs: 60,
      malformedGraceMs: 400,
      pollIntervalMs: 20,
      timeoutMs: 2000,
    }
  );

  assert.equal(res.ok, true);
  assert.equal(res.result_kind, "ops");
  assert.ok(res.artifact.includes('path="a.ts"'));
  assert.equal(res.summary, "- Updated a.ts cleanly");
});

test("v1.1.3: waitForCompletion fast-fails silent submit drop (net=idle, inLen=0) after 1 retry instead of waiting 90s", async () => {
  const { waitForCompletion } = await import("../dist/lib/contentPipeline.mjs");
  const dom = new JSDOM(`<!doctype html><html><body><div class="ql-editor"></div></body></html>`, {
    url: "https://gemini.google.com/app",
  });
  const doc = dom.window.document;
  let retryCalls = 0;
  const mockAdapter = {
    getInputElement: () => doc.querySelector(".ql-editor"),
    getSubmitButton: () => null,
    getStopButton: () => null,
    getFileInput: () => null,
    getDropZone: () => null,
    getResponseContainer: () => doc.body,
    getLatestResponseText: () => "",
    isStreaming: () => false,
    detectAlertCondition: () => null,
    getNewChatButton: () => null,
  };
  const started = Date.now();
  const outcome = await waitForCompletion(mockAdapter, {
    jobId: "job_silent_drop",
    delimiterNonce: "bbx_sd1",
    debounceMs: 60,
    pollIntervalMs: 25,
    timeoutMs: 5000,
    silentDropDetectMs: 120,
    onSilentDropRetry: () => {
      retryCalls++;
    },
    win: dom.window,
    MutationObserverCtor: dom.window.MutationObserver,
  });
  const elapsed = Date.now() - started;
  assert.equal(retryCalls, 1, "should retry submit exactly once on silent drop");
  assert.equal(outcome.kind, "alert");
  assert.equal(outcome.alert.reason, "STREAM_STALL");
  assert.ok(outcome.alert.detail.includes("Silent submit drop"), outcome.alert.detail);
  assert.ok(elapsed < 1500, `expected fast-fail < 1500ms, got ${elapsed}ms`);
});

test("v2.4.0 injectAndSubmitPrompt NEVER clicks mutated in-place Stop button during slow Angular submit transition", async () => {
  const { injectAndSubmitPrompt } = await import("../dist/lib/contentPipeline.mjs");
  const { DefaultDomAdapter, compileSelectorProfile, DEFAULT_EXTERNAL_SELECTORS } = await import(
    "../dist/lib/domAdapter.mjs"
  );
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <main>
        <div class="input-area-container">
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <button class="send-button" aria-label="Gửi tin nhắn" type="button">Send</button>
        </div>
      </main>
    </body></html>`,
    { url: "https://gemini.google.com/app" }
  );
  const doc = dom.window.document;
  const btn = doc.querySelector("button.send-button");
  const inp = doc.querySelector(".ql-editor");
  let stopClicks = 0;
  let sendClicks = 0;

  btn.addEventListener("click", () => {
    if (btn.classList.contains("stop")) {
      stopClicks++;
      return;
    }
    sendClicks++;
    // Simulate delayed Angular morph at 440ms (after prompt injected, right before retry check)
    setTimeout(() => {
      btn.classList.add("stop");
      btn.setAttribute("aria-label", "Dừng phản hồi");
      inp.textContent = "";
    }, 440);
  });

  const adapter = new DefaultDomAdapter(doc, compileSelectorProfile(DEFAULT_EXTERNAL_SELECTORS));
  await injectAndSubmitPrompt(adapter, "Hello Helium", dom.window);
  await new Promise((r) => setTimeout(r, 120));

  assert.equal(sendClicks, 1, "Send should be clicked exactly once");
  assert.equal(stopClicks, 0, "Stop button must NEVER be clicked by Attempt 2 stale fallback");
});

test("v2.5.0 DefaultDomAdapter rescues non-empty sibling panel & plain-text responses (prevents empty 'Completed.' fallback)", () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body><main>
      <user-query><div class="query-text">phân tích cấu trúc thư mục</div></user-query>
      <model-response>
        <message-content></message-content>
        <div class="markdown-main-panel"><p>Thư mục dự án gồm <code>daemon/</code>, <code>extension/</code> và <code>OCR/</code>.</p></div>
      </model-response>
    </main></body></html>`,
    { url: "https://gemini.google.com/app/abc123" }
  );
  const adapter = new DefaultDomAdapter(dom.window.document);
  const extracted = adapter.getLatestResponseText();
  assert.ok(
    extracted.includes("Thư mục dự án gồm") && extracted.includes("`OCR/`"),
    `Expected actual DOM text when first message-content placeholder is empty, got: ${JSON.stringify(extracted)}`
  );
});

test("v2.5.0 DefaultDomAdapter discovers DeepSeek V3/R1 (DeepThink) and Claude models + toggles DeepThink", async () => {
  const dsDom = new JSDOM(
    `<!DOCTYPE html><html><body><main>
      <form>
        <textarea placeholder="Message DeepSeek"></textarea>
        <button type="button" class="ds-toggle-button" aria-pressed="false">DeepThink</button>
        <button type="button">Search</button>
        <button type="button" aria-label="Send">↑</button>
      </form>
      <div class="ds-markdown"><p>Hello from DeepSeek V3</p></div>
    </main></body></html>`,
    { url: "https://chat.deepseek.com/" }
  );
  const dsDoc = dsDom.window.document;
  const dtBtn = dsDoc.querySelector(".ds-toggle-button");
  dtBtn.addEventListener("click", () => {
    const cur = dtBtn.getAttribute("aria-pressed") === "true";
    dtBtn.setAttribute("aria-pressed", cur ? "false" : "true");
  });
  const dsAdapter = new DefaultDomAdapter(dsDoc);
  const dsModels = await dsAdapter.discoverAvailableModels(false);
  assert.equal(dsModels.length, 2);
  assert.equal(dsModels[0].provider, "deepseek");
  assert.ok(dsModels.find((m) => m.name === "DeepSeek V3" && m.selected));

  const switchRes = await dsAdapter.selectModelDetailed("DeepSeek R1");
  assert.equal(switchRes.ok, true);
  assert.equal(switchRes.active_model, "DeepSeek R1");

  const claudeDom = new JSDOM(
    `<!DOCTYPE html><html><body><main>
      <fieldset>
        <div class="ProseMirror" contenteditable="true"></div>
        <button data-testid="model-selector-dropdown" aria-haspopup="menu">Claude Sonnet 4</button>
        <button aria-label="Send Message">Send</button>
      </fieldset>
      <div data-testid="assistant-message" class="font-claude-response"><p>Ready from Claude</p></div>
    </main></body></html>`,
    { url: "https://claude.ai/new" }
  );
  const claudeAdapter = new DefaultDomAdapter(claudeDom.window.document);
  const claudeModels = await claudeAdapter.discoverAvailableModels(false);
  assert.ok(claudeModels.length >= 2);
  assert.equal(claudeModels[0].provider, "claude");
  assert.ok(claudeModels.some((m) => /Sonnet/i.test(m.name) && m.selected));
  assert.ok(claudeAdapter.getLatestResponseText().includes("Ready from Claude"));
});

test("v2.5.0 Per-provider effort matrix: Claude Opus (Max) vs Haiku (none) vs DeepSeek (none)", async () => {
  const dsDom = new JSDOM(
    `<!DOCTYPE html><html><body><main>
      <textarea placeholder="Message DeepSeek"></textarea>
    </main></body></html>`,
    { url: "https://chat.deepseek.com/" }
  );
  const dsAdapter = new DefaultDomAdapter(dsDom.window.document);
  const dsModels = await dsAdapter.discoverAvailableModels(false);
  assert.equal(dsModels.every((m) => m.supports_effort === false && m.efforts.length === 0), true);

  const claudeDom = new JSDOM(
    `<!DOCTYPE html><html><body><main>
      <div class="ProseMirror" contenteditable="true"></div>
      <button data-testid="model-selector-dropdown" aria-haspopup="menu">Claude Opus 4</button>
    </main></body></html>`,
    { url: "https://claude.ai/new" }
  );
  const claudeAdapter = new DefaultDomAdapter(claudeDom.window.document);
  const claudeModels = await claudeAdapter.discoverAvailableModels(false);
  const opus = claudeModels.find((m) => /opus/i.test(m.name));
  const haiku = claudeModels.find((m) => /haiku/i.test(m.name));
  assert.ok(opus && opus.supports_effort && opus.efforts.includes("Max"), "Claude Opus should include Max effort");
  assert.ok(haiku && !haiku.supports_effort && haiku.efforts.length === 0, "Claude Haiku should not expose efforts");
});

test("v3.5.0 DefaultDomAdapter & waitForCompletion ignore standalone 'Hoàn thành' / UI status chips and extract real response", async () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body><main>
      <user-query>Phân tích cấu trúc dự án</user-query>
      <model-response>
        <message-content><p>Kết quả phân tích chi tiết: dự án có 3 tầng chính (daemon, extension, vscode-extension).</p></message-content>
        <message-content><p>Hoàn thành</p></message-content>
      </model-response>
    </main></body></html>`,
    { url: "https://gemini.google.com/app" }
  );
  const adapter = new DefaultDomAdapter(dom.window.document);
  const text = adapter.getLatestResponseText();
  assert.ok(
    text.includes("Kết quả phân tích chi tiết"),
    `Must skip trailing 'Hoàn thành' status chip and extract real answer, got: ${text}`
  );
  assert.notEqual(text.trim(), "Hoàn thành");

  // When ONLY "Hoàn thành" is initially rendered, waitForCompletion must NOT resolve "Hoàn thành" as final output
  const dom2 = new JSDOM(
    `<!DOCTYPE html><html><body><main>
      <user-query>Chào bạn</user-query>
      <model-response>
        <message-content><p>Hoàn thành</p></message-content>
      </model-response>
    </main></body></html>`,
    { url: "https://gemini.google.com/app" }
  );
  const adapter2 = new DefaultDomAdapter(dom2.window.document);
  assert.equal(adapter2.getLatestResponseText(), "");

  setTimeout(() => {
    const mc = dom2.window.document.querySelector("model-response message-content");
    mc.innerHTML = `<p>&lt;blindbox_out job_id="job_ht1" nonce="bbx_ht1"&gt;Nội dung trả lời thật sự.&lt;/blindbox_out&gt;&lt;blindbox_summary nonce="bbx_ht1"&gt;- ok&lt;/blindbox_summary&gt;</p>`;
  }, 60);

  const outcome = await waitForCompletion(adapter2, {
    jobId: "job_ht1",
    delimiterNonce: "bbx_ht1",
    debounceMs: 60,
    timeoutMs: 2500,
    pollIntervalMs: 20,
    win: dom2.window,
    MutationObserverCtor: dom2.window.MutationObserver,
  });
  assert.equal(outcome.kind, "parsed");
  assert.equal(outcome.result.kind, "success");
  assert.equal(outcome.result.artifact, "Nội dung trả lời thật sự.");
});

test("v3.8.0 isProcessSessionNoopChunk filters 17B and 36B WebChannel keepalives while keeping real payloads", async () => {
  const { isProcessSessionNoopChunk } = await import("../dist/lib/netTap.mjs");
  assert.equal(isProcessSessionNoopChunk('17\n[[1,["noop"]]]\n'), true);
  assert.equal(isProcessSessionNoopChunk('36\n[[2,["noop"]],[3,["noop"]]]\n'), true);
  assert.equal(isProcessSessionNoopChunk("   \n"), true);
  assert.equal(
    isProcessSessionNoopChunk('2836\n[[4,["wrb.fr",null,"[\\"Translating real response content...\\"]"]]]\n'),
    false
  );
});

test("v3.8.0 waitForCompletion retries unsent composer prompt even when 1006B processSession handshake arrives first", async () => {
  const { dom } = createGeminiStyleDom("vi");
  const editor = dom.window.document.querySelector("rich-textarea .ql-editor");
  const sendBtn = dom.window.document.querySelector("button.send-button");
  editor.textContent =
    'Read the full task prompt & context attached in `job_36HY5R_prompt.txt` and execute it immediately following the exact <blindbox_*> protocol tags (job_id="job_unsent", nonce="bbx_unsent").';
  sendBtn.disabled = false;

  const adapter = new DefaultDomAdapter(dom.window.document);
  const netListeners = new Set();
  const fakeNetTap = {
    getLatest: () => null,
    subscribe: (fn) => {
      netListeners.add(fn);
      return () => netListeners.delete(fn);
    },
    dispose: () => netListeners.clear(),
  };

  let retryCalls = 0;
  const pending = waitForCompletion(adapter, {
    jobId: "job_unsent",
    delimiterNonce: "bbx_unsent",
    debounceMs: 60,
    timeoutMs: 9000,
    pollIntervalMs: 50,
    win: dom.window,
    netTap: fakeNetTap,
    MutationObserverCtor: dom.window.MutationObserver,
    onRetryUnsent: () => {
      retryCalls++;
      editor.textContent = "";
      const history = dom.window.document.querySelector("infinite-scroller.chat-history");
      const mr = dom.window.document.createElement("model-response");
      mr.innerHTML = `<message-content><p>&lt;blindbox_out job_id="job_unsent" nonce="bbx_unsent"&gt;Submitted on retry!&lt;/blindbox_out&gt;&lt;blindbox_summary nonce="bbx_unsent"&gt;- ok&lt;/blindbox_summary&gt;</p></message-content>`;
      history.appendChild(mr);
    },
  });

  // Simulate Profile 4's 1006B processSession handshake/upload frame arriving while composer still holds 210 unsent chars
  for (const fn of netListeners) {
    fn({
      __orbitNetTap: true,
      kind: "chunk",
      reqId: 1,
      startedAt: Date.now(),
      text: "",
      thinkingChars: 0,
      bytes: 1006,
      endpoint: "processSession",
    });
  }

  const outcome = await pending;
  assert.ok(retryCalls >= 1, `Expected unsent-composer retry to fire even after 1006B processSession chunk, got retryCalls=${retryCalls}`);
  assert.equal(outcome.kind, "parsed");
  assert.equal(outcome.result.kind, "success");
  assert.equal(outcome.result.artifact, "Submitted on retry!");
});

test("v3.8.0 executeFollowupTurn re-syncs drifted model picker back to requested Neon (High)", async () => {
  const { dom } = createGeminiStyleDom("en");
  const editor = dom.window.document.querySelector("rich-textarea .ql-editor");
  const sendBtn = dom.window.document.querySelector("button.send-button");
  const history = dom.window.document.querySelector("infinite-scroller.chat-history");
  let activeModel = "Helium High";
  let resyncCalls = [];
  const baseAdapter = new DefaultDomAdapter(dom.window.document);
  const proxyAdapter = new Proxy(baseAdapter, {
    get(target, prop, receiver) {
      if (prop === "getActiveModelName") return () => activeModel;
      if (prop === "selectModelDetailed") {
        return async (wanted) => {
          resyncCalls.push(wanted);
          activeModel = "Neon High";
          return {
            ok: true,
            active_model: activeModel,
            verified_effort: "High",
            picker_found: true,
            base_matched: true,
            effort_matched: true,
            diag: "mock_resync",
          };
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  editor.addEventListener("input", () => {
    sendBtn.disabled = (editor.textContent ?? "").trim().length === 0;
  });
  sendBtn.addEventListener("click", () => {
    editor.textContent = "";
    sendBtn.disabled = true;
    setTimeout(() => {
      const mr = dom.window.document.createElement("model-response");
      mr.innerHTML = `<message-content><p>&lt;blindbox_out job_id="job_m" nonce="bbx_m2"&gt;Turn 2 done on Neon High&lt;/blindbox_out&gt;&lt;blindbox_summary nonce="bbx_m2"&gt;- ok&lt;/blindbox_summary&gt;</p></message-content>`;
      history.appendChild(mr);
    }, 30);
  });

  const res = await executeFollowupTurn(
    {
      slot_id: "slot_chrome_default",
      job_id: "job_m",
      prompt_text: "Continue Turn 2",
      delimiter_nonce: "bbx_m2",
      turn_index: 2,
      selected_model: "Neon (High)",
    },
    { adapter: proxyAdapter, win: dom.window, debounceMs: 50, pollIntervalMs: 25, timeoutMs: 3000 }
  );

  assert.deepEqual(resyncCalls, ["Neon (High)"], "Must re-select Neon (High) when picker drifted to Helium High");
  assert.equal(res.ok, true);
  assert.equal(res.executed_model, "Neon High");
});

test("v3.8.0 Gemini 4 React/StyleX (mr=0/0) Pass 3b extracts post-stream plain-text/error after lastUserTurn without leaking while streaming", () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <main>
      <div class="react-turn-1-user">
        <p>[TASK INSTRUCTION] Old turn 1 prompt nonce="bbx_t1"</p>
      </div>
      <div class="react-turn-1-model">
        <p>&lt;blindbox_request job_id="job_r" nonce="bbx_t1"&gt;&lt;run_script lang="python"&gt;print(1)&lt;/run_script&gt;&lt;/blindbox_request&gt;</p>
      </div>
      <div class="react-turn-2-user">
        <p>Full tool results for Turn 1 are attached. nonce="bbx_t2"</p>
      </div>
      <div class="react-turn-2-model">
        <div class="x-thought-header">Analyzing localscope evidence carefully</div>
        <div class="x-reply">I seem to be encountering an error. Can I try something else for you?</div>
      </div>
      <button class="send-button stop" aria-label="Stop response"></button>
    </main>
  </body></html>`);
  const adapter = new DefaultDomAdapter(dom.window.document);

  // While streaming (stop button visible), Pass 3b must NOT leak untagged React divs!
  assert.equal(adapter.isStreaming(), true);
  assert.equal(adapter.getLatestResponseText("bbx_t2"), "");

  // Once streaming finishes (stop button removed), Pass 3b extracts the Turn 2 reply cleanly
  // while skipping thought-classed elements and Turn 1!
  dom.window.document.querySelector("button.send-button.stop")?.remove();
  assert.equal(adapter.isStreaming(), false);
  const extracted = adapter.getLatestResponseText("bbx_t2");
  assert.ok(
    extracted.includes("I seem to be encountering an error"),
    `Expected post-stream React/StyleX reply to be extracted, got: ${JSON.stringify(extracted)}`
  );
  assert.ok(!extracted.includes("Analyzing localscope"), "Must skip thought-classed containers");
});

test("v3.8.0 detectAlertCondition catches transient Gemini snackbar errors", () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <main></main>
    <div class="mat-mdc-snack-bar-container">Something went wrong. Please try again.</div>
  </body></html>`);
  const adapter = new DefaultDomAdapter(dom.window.document);
  const alert = adapter.detectAlertCondition();
  assert.ok(alert !== null, "Expected snackbar transient error to trigger DOM_ERROR alert");
  assert.equal(alert.reason, "DOM_ERROR");
  assert.ok(alert.detail.toLowerCase().includes("something went wrong"));
});

test("v3.8.0 persistent GET processSession (reqId=1) chunks are NOT dropped after POST (reqId=2) start", async () => {
  const { dom } = createGeminiStyleDom("en");
  const doc = dom.window.document;
  const history = doc.querySelector("infinite-scroller.chat-history");
  const stopBtn = doc.createElement("button");
  stopBtn.className = "send-button stop";
  stopBtn.setAttribute("aria-label", "Stop response");
  doc.querySelector(".input-area-container").appendChild(stopBtn);

  const listeners = new Set();
  const fakeNetTap = {
    getLatest: () => null,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispose: () => listeners.clear(),
  };

  const adapter = new DefaultDomAdapter(doc);
  const pending = waitForCompletion(adapter, {
    jobId: "job_ps_reqid",
    delimiterNonce: "bbx_ps1234",
    win: dom.window,
    MutationObserverCtor: dom.window.MutationObserver,
    netTap: fakeNetTap,
    debounceMs: 40,
    pollIntervalMs: 25,
    timeoutMs: 3000,
  });

  // 1. POST processSession submits prompt with higher reqId=5
  for (const fn of listeners) {
    fn({
      __orbitNetTap: true,
      kind: "start",
      reqId: 5,
      startedAt: Date.now(),
      text: "",
      thinkingChars: 0,
      bytes: 0,
      endpoint: "processSession",
    });
  }
  // 2. Background batchexecute finishes with kind="done" -> must NOT clear processSession netActive
  for (const fn of listeners) {
    fn({
      __orbitNetTap: true,
      kind: "done",
      reqId: 6,
      startedAt: Date.now(),
      text: "",
      thinkingChars: 0,
      bytes: 400,
      endpoint: "batchexecute",
    });
  }
  // 3. Persistent GET processSession stream (opened earlier with reqId=1 < 5!) delivers substantive payload
  for (const fn of listeners) {
    fn({
      __orbitNetTap: true,
      kind: "chunk",
      reqId: 1,
      startedAt: Date.now(),
      text: "",
      thinkingChars: 0,
      bytes: 4096,
      endpoint: "processSession",
    });
  }

  // 4. DOM finishes response and stop button disappears
  setTimeout(() => {
    stopBtn.remove();
    const mr = doc.createElement("model-response");
    mr.innerHTML = `<message-content><p>&lt;blindbox_out job_id="job_ps_reqid" nonce="bbx_ps1234"&gt;PS OK&lt;/blindbox_out&gt;&lt;blindbox_summary nonce="bbx_ps1234"&gt;- ok&lt;/blindbox_summary&gt;</p></message-content>`;
    history.appendChild(mr);
  }, 60);

  const outcome = await pending;
  assert.equal(outcome.kind, "parsed");
  assert.equal(outcome.result.kind, "success");
  assert.equal(outcome.result.artifact, "PS OK");
});

test("v3.8.0 Gemini 4 <p> leaf fast-path extracts reply sharing parent with user bubble and ignores non-DeepSeek SVG <rect> icons", () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <main>
        <div class="shared-thread">
          <div class="user-bubble">You are OrbitAgents, a senior software engineer connected to the local XML Host Bridge. Protocol (job_id="job_leaf" nonce="bbx_leaf99")</div>
          <p>&lt;blindbox_out job_id="job_leaf" nonce="bbx_leaf99"&gt;LEAF_OK&lt;/blindbox_out&gt;&lt;blindbox_summary nonce="bbx_leaf99"&gt;- Leaf extracted&lt;/blindbox_summary&gt;</p>
        </div>
        <div class="input-area-container">
          <rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>
          <button aria-label="Tools"><svg><rect width="12" height="12"></rect></svg></button>
        </div>
      </main>
    </body></html>`,
    { url: "https://gemini.google.com/app/test123" }
  );
  const adapter = new DefaultDomAdapter(dom.window.document);
  assert.equal(
    adapter.isStreaming(),
    false,
    "Gemini SVG <rect> toolbar icon inside composer must NEVER trigger false isStreaming=true"
  );
  const extracted = adapter.getLatestResponseText("bbx_leaf99");
  assert.ok(extracted.includes("LEAF_OK"), `Expected LEAF_OK from <p> leaf fast-path, got: ${extracted}`);
  assert.ok(!extracted.includes("You are OrbitAgents"), "Must not absorb user prompt bubble");
});

test("v3.8.0 executeFollowupTurn self-heals Gemini transient error in-place via Regenerate button with zero failover", async () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <main>
        <div data-blindbox-responses>
          <div data-turn-role="user">Turn 0 prompt</div>
          <model-response><message-content>Turn 0 tool request</message-content></model-response>
        </div>
        <button id="regen-btn" aria-label="Redo">Redo</button>
        <textarea data-blindbox-input></textarea>
        <button data-blindbox-submit>Send</button>
      </main>
    </body></html>`,
    { url: "https://gemini.google.com/app/conv_heal_123" }
  );
  const { document } = dom.window;
  const responses = document.querySelector("[data-blindbox-responses]");
  const inp = document.querySelector("[data-blindbox-input]");
  const sendBtn = document.querySelector("[data-blindbox-submit]");
  const regenBtn = document.querySelector("#regen-btn");
  let regenClicks = 0;

  sendBtn.addEventListener("click", () => {
    inp.value = "";
    setTimeout(() => {
      const mr = document.createElement("model-response");
      mr.innerHTML = `<message-content>I'm having a hard time fulfilling your request. Can I help you with something else instead?</message-content>`;
      responses.appendChild(mr);
    }, 20);
  });

  regenBtn.addEventListener("click", () => {
    regenClicks++;
    setTimeout(() => {
      const all = responses.querySelectorAll("model-response");
      const last = all[all.length - 1];
      const mc = last.querySelector("message-content");
      mc.textContent =
        '<blindbox_out job_id="job_heal" nonce="bbx_heal77">HEALED_IN_PLACE_OK</blindbox_out><blindbox_summary nonce="bbx_heal77">- Recovered via Redo</blindbox_summary>';
    }, 25);
  });

  const res = await executeFollowupTurn(
    {
      type: "FOLLOWUP_PROMPT",
      slot_id: "slot_test",
      job_id: "job_heal",
      turn_index: 1,
      prompt_text: "[REQUESTED CONTEXT]\nSHUTDOWN_OK",
      delimiter_nonce: "bbx_heal77",
    },
    { win: dom.window, debounceMs: 30, pollIntervalMs: 15, timeoutMs: 4000 }
  );
  assert.equal(regenClicks, 1, "Must click in-place Regenerate/Redo button once");
  assert.equal(res.ok, true, `Expected ok=true after in-place heal, got: ${JSON.stringify(res)}`);
  assert.equal(res.artifact, "HEALED_IN_PLACE_OK");
});

test("v3.8.0 waitForCompletion NEVER prematurely resolves <blindbox_request> while Stop button is active and <blindbox_ops> is still streaming", async () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <main>
        <div data-blindbox-responses>
          <div data-turn-role="user">Build multi-file app</div>
          <model-response><message-content></message-content></model-response>
        </div>
        <button class="send-button stop" aria-label="Stop response">Stop</button>
      </main>
    </body></html>`,
    { url: "https://gemini.google.com/app/conv_multiblock" }
  );
  const { document } = dom.window;
  const mc = document.querySelector("message-content");
  const stopBtn = document.querySelector("button.stop");
  const adapter = new DefaultDomAdapter(document);

  // Chunk 1: emits <blindbox_request><update_plan .../></blindbox_request> while Stop is STILL active
  mc.textContent =
    '<blindbox_request job_id="job_mb" nonce="bbx_mb123456"><update_plan steps="Build:in_progress" /></blindbox_request>';

  const pending = waitForCompletion(adapter, {
    jobId: "job_mb",
    delimiterNonce: "bbx_mb123456",
    debounceMs: 40,
    pollIntervalMs: 15,
    timeoutMs: 4000,
    win: dom.window,
    MutationObserverCtor: dom.window.MutationObserver,
  });

  // Chunk 2 arrives 350ms later (> old 150ms fastThreshold!) with full <blindbox_ops>
  setTimeout(() => {
    mc.textContent +=
      '\n<blindbox_ops job_id="job_mb" nonce="bbx_mb123456"><file_write path="app.py" op="create">print("ok")</file_write></blindbox_ops><blindbox_summary nonce="bbx_mb123456">- Created app.py</blindbox_summary>';
    stopBtn.classList.remove("stop");
    stopBtn.setAttribute("aria-label", "Send message");
  }, 350);

  const outcome = await pending;
  assert.equal(outcome.kind, "parsed");
  assert.equal(outcome.result.kind, "request");
  assert.ok(
    outcome.result.requestXml.includes('<file_write path="app.py"') &&
      outcome.result.requestXml.includes("<update_plan"),
    `Must preserve BOTH <update_plan> and streamed <file_write>, got: ${outcome.result.requestXml}`
  );
});

test("v3.8.0+ Phase 1: persistent Gemini transient error classifies as UPSTREAM_ERROR (not DOM_ERROR) and Redo dropdown clicks 'Thử lại'", async () => {
  // Part A: Redo dropdown menu opens "Thử lại" / "Dài hơn" / "Ngắn hơn" -> clickRegenerateButton clicks "Thử lại"
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <main>
        <div data-blindbox-responses>
          <div data-turn-role="user">Inspect repo</div>
          <model-response><message-content>I encountered an error and couldn't complete your request.</message-content></model-response>
        </div>
        <button id="redo-trigger" aria-label="Thử lại">Thử lại</button>
        <div id="menu-host"></div>
      </main>
    </body></html>`,
    { url: "https://gemini.google.com/app/conv_redo_menu" }
  );
  const { document } = dom.window;
  let tryAgainClicked = false;
  document.getElementById("redo-trigger").addEventListener("click", () => {
    const host = document.getElementById("menu-host");
    host.innerHTML = `<div role="menu">
      <button role="menuitem" id="mi-longer">Dài hơn</button>
      <button role="menuitem" id="mi-shorter">Ngắn hơn</button>
      <button role="menuitem" id="mi-unpers">Không cá nhân hoá</button>
      <button role="menuitem" id="mi-retry">Thử lại</button>
    </div>`;
    document.getElementById("mi-retry").addEventListener("click", () => {
      tryAgainClicked = true;
    });
  });

  const adapter = new DefaultDomAdapter(document);
  // While Redo menu is open, passive discoverAvailableModels(false) MUST NOT pollute catalog with Dài hơn / Thử lại!
  document.getElementById("redo-trigger").click();
  const passiveModels = await adapter.discoverAvailableModels(false);
  const names = passiveModels.map((m) => m.name);
  assert.ok(!names.includes("Dài hơn") && !names.includes("Ngắn hơn") && !names.includes("Thử lại"), `Redo menu polluted model catalog: ${JSON.stringify(names)}`);

  // Reset menu host and verify clickRegenerateButton clicks the submenu "Thử lại"
  document.getElementById("menu-host").innerHTML = "";
  const clicked = await adapter.clickRegenerateButton();
  assert.equal(clicked, true);
  assert.equal(tryAgainClicked, true, "clickRegenerateButton must click 'Thử lại' inside opened Redo dropdown");

  // Part B: waitForCompletion classifies transient Gemini server error as UPSTREAM_ERROR
  const outcome = await waitForCompletion(adapter, {
    jobId: "job_upstream_err",
    delimiterNonce: "bbx_up99",
    debounceMs: 30,
    pollIntervalMs: 15,
    timeoutMs: 2000,
    win: dom.window,
    MutationObserverCtor: dom.window.MutationObserver,
  });
  assert.equal(outcome.kind, "alert");
  assert.equal(outcome.alert.reason, "UPSTREAM_ERROR", `Expected UPSTREAM_ERROR, got: ${JSON.stringify(outcome.alert)}`);
});

test("v3.8.0+ Phase 1: Pass 3b rejects 'Neon High selected  Gemini is AI...' status chrome and ignores [SELF-HEAL RETRY] bubbles", () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <main>
        <div class="thread">
          <div class="turn-u">You are OrbitAgents, a senior software engineer connected to the local XML Host Bridge.</div>
          <div class="turn-u">[SELF-HEAL RETRY]\nThe previous response returned a temporary error.</div>
          <div role="status" class="mat-mdc-snack-bar-container">Neon High selected  Gemini is AI and can make mistakes.</div>
        </div>
        <div class="input-area-container">
          <rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>
        </div>
      </main>
    </body></html>`,
    { url: "https://gemini.google.com/app/conv_chrome_leak" }
  );
  const adapter = new DefaultDomAdapter(dom.window.document);
  const text = adapter.getLatestResponseText("bbx_leak_guard");
  assert.equal(text, "", `Expected empty extraction instead of leaking UI chrome/self-heal prompt, got: ${JSON.stringify(text)}`);
});

test("v3.8.0+ Live-Fix: React/StyleX 60-paragraph user prompt bubble NEVER leaks '4) Missing context: <blindbox_error>...</blindbox_error>' as assistant reply", () => {
  const fillers = Array.from({ length: 55 }, (_, i) => `<p>Workspace line ${i + 1}</p>`).join("\n");
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <main>
        <div class="thread">
          <div class="react-user-bubble">
            <p>You are OrbitAgents, a senior software engineer connected to the local XML Host Bridge.</p>
            <p>Protocol (job_id="job_react60" nonce="bbx_r6099"):</p>
            ${fillers}
            <p>4) Missing context: &lt;blindbox_error job_id="job_react60" nonce="bbx_r6099" code="MISSING_CONTEXT"&gt;...&lt;/blindbox_error&gt;</p>
            <p>Task: Analyze localscope</p>
          </div>
        </div>
        <div class="input-area-container">
          <div id="chat-input" contenteditable="true" role="textbox"></div>
        </div>
      </main>
    </body></html>`,
    { url: "https://gemini.google.com/app/conv_react60" }
  );
  const adapter = new DefaultDomAdapter(dom.window.document);
  const extracted = adapter.getLatestResponseText("bbx_r6099");
  assert.equal(
    extracted,
    "",
    `60-paragraph React user prompt bubble must NEVER leak '4) Missing context:' as response, got: ${JSON.stringify(extracted)}`
  );
});

test("v3.8.0+ Live-Fix: StreamGenerate start buffered before mount is NOT hijacked or killed by 383B processSession WebChannel pings during bare-/app Neon High thinking", async () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <main>
        <div class="thread">
          <div class="user-bubble">Audit localscope</div>
        </div>
        <div class="input-area-container">
          <rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>
          <button aria-label="Stop response" class="stop">Stop</button>
        </div>
      </main>
    </body></html>`,
    { url: "https://gemini.google.com/app#orbit_worker=1" }
  );
  const { window } = dom;
  const adapter = new DefaultDomAdapter(window.document);
  const netTap = createNetTapHandle(window, Date.now() - 2000);
  const t0 = Date.now();

  // 1. Simulate StreamGenerate XHR starting BEFORE waitForCompletion mounts,
  //    immediately followed by a background batchexecute event (previously overwrote single-slot `latest`!)
  window.postMessage(
    {
      __orbitNetTap: true,
      kind: "start",
      reqId: 10,
      startedAt: t0,
      text: "",
      thinkingChars: 0,
      bytes: 0,
      endpoint: "StreamGenerate",
      modelHeader: "[3,2]",
    },
    "*"
  );
  window.postMessage(
    {
      __orbitNetTap: true,
      kind: "done",
      reqId: 11,
      startedAt: t0 + 10,
      text: "",
      thinkingChars: 0,
      bytes: 0,
      endpoint: "batchexecute",
    },
    "*"
  );
  await new Promise((r) => setTimeout(r, 20));

  // Verify multi-event buffer retained StreamGenerate start alongside batchexecute
  const recent = netTap.getRecent();
  assert.ok(
    recent.some((e) => e.endpoint === "StreamGenerate" && e.kind === "start"),
    `Expected buffered StreamGenerate start event, got: ${JSON.stringify(recent)}`
  );

  const waitPromise = waitForCompletion(adapter, {
    jobId: "job_neon_think",
    delimiterNonce: "bbx_nt99",
    debounceMs: 30,
    pollIntervalMs: 20,
    timeoutMs: 5000,
    win: window,
    netTap,
    MutationObserverCtor: window.MutationObserver,
  });

  // 2. Simulate routine 383B processSession WebChannel ping arriving while StreamGenerate is still thinking
  await new Promise((r) => setTimeout(r, 40));
  window.postMessage(
    {
      __orbitNetTap: true,
      kind: "chunk",
      reqId: 1,
      startedAt: Date.now(),
      text: "",
      thinkingChars: 0,
      bytes: 383,
      endpoint: "processSession",
    },
    "*"
  );
  // Also simulate processSession reconnecting (done) while StreamGenerate is STILL open!
  await new Promise((r) => setTimeout(r, 40));
  window.postMessage(
    {
      __orbitNetTap: true,
      kind: "done",
      reqId: 1,
      startedAt: Date.now(),
      text: "",
      thinkingChars: 0,
      bytes: 0,
      endpoint: "processSession",
    },
    "*"
  );

  // 3. Finally StreamGenerate finishes with the real answer — must resolve cleanly as parsed!
  await new Promise((r) => setTimeout(r, 60));
  window.postMessage(
    {
      __orbitNetTap: true,
      kind: "done",
      reqId: 10,
      startedAt: t0,
      text: '<blindbox_out job_id="job_neon_think" nonce="bbx_nt99">Audit passed cleanly.</blindbox_out><blindbox_summary nonce="bbx_nt99">- Done</blindbox_summary>',
      thinkingChars: 240,
      bytes: 4096,
      endpoint: "StreamGenerate",
    },
    "*"
  );

  const outcome = await waitPromise;
  netTap.dispose();
  assert.equal(outcome.kind, "parsed", `Expected parsed outcome, got: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.result.kind, "success");
  assert.equal(outcome.result.artifact, "Audit passed cleanly.");
});

test("v3.8.0+ NetTap feedProcessSessionChunk reassembles split WebChannel frames, skips prompt echoes, and detects finishReason turn completion", async () => {
  const { createWrbParseState, feedProcessSessionChunk } = await import("../dist/lib/netTap.mjs");
  const st = createWrbParseState();

  // 1. Keepalive noop frame must be ignored
  assert.equal(feedProcessSessionChunk(st, '17\n[[1,["noop"]]]\n'), false);
  assert.equal(st.bestText, "");

  // 2. Prompt echo frame must NEVER pollute bestText
  const echoFrame = JSON.stringify([[2, [{ responseText: 'You are OrbitAgents, Protocol (job_id="job_x" nonce="bbx_1")' }]]]) + "\n";
  feedProcessSessionChunk(st, echoFrame);
  assert.equal(st.bestText, "", "Prompt echo must be rejected");

  // 3. Real WebChannel frame split across two XHR progress chunks (thinking + response + finishReason)
  const fullPayload = JSON.stringify([
    [
      3,
      [
        {
          conversationId: "c_abc1234567",
          thoughtSummary: "Inspecting localscope files",
          responseText: '<blindbox_out job_id="job_ps1" nonce="bbx_ps01">All 7 checks passed.</blindbox_out><blindbox_summary nonce="bbx_ps01">- Done</blindbox_summary>',
          finishReason: "STOP",
        },
      ],
    ],
  ]);
  const splitAt = Math.floor(fullPayload.length / 2);
  const part1 = `${fullPayload.length}\n${fullPayload.slice(0, splitAt)}`;
  const part2 = `${fullPayload.slice(splitAt)}\n`;

  assert.equal(feedProcessSessionChunk(st, part1), false, "Incomplete split JSON waits in buffer");
  assert.equal(feedProcessSessionChunk(st, part2), true, "Second chunk completes frame and extracts response");
  assert.equal(st.thinkingText, "Inspecting localscope files");
  assert.ok(st.bestText.includes("All 7 checks passed."));
  assert.equal(st.conversationCtx?.[0], "c_abc1234567");
  assert.equal(st.turnFinished, true, "finishReason=STOP must flag turnFinished for 0ms NetTap completion");
});

test("v3.9.0 Gemini 4 React/StyleX shared turn wrapper NEVER lets lastUserTurn swallow assistant reply or server error", async () => {
  const { DefaultDomAdapter } = await import("../dist/lib/domAdapter.mjs");
  const { JSDOM } = await import("jsdom");

  // Case 1: Shared turn container wrapping BOTH user prompt bubble and plain/error assistant reply
  const dom1 = new JSDOM(`<!doctype html><html><body>
    <main>
      <div class="x9f619 turn-wrapper">
        <div class="x9f619 user-bubble">
          <p>You are OrbitAgents, Protocol (job_id="job_r1" nonce="bbx_r001")</p>
          <p>[REQUEST] Kiểm toán file server.py</p>
        </div>
        <div class="x9f619 xeuugli assistant-reply">
          <p>I seem to be encountering an error. Can I try something else for you?</p>
        </div>
      </div>
      <div class="input-area-container"><div role="textbox" contenteditable="true"></div></div>
    </main>
  </body></html>`);
  const adapter1 = new DefaultDomAdapter(dom1.window.document);
  const extracted1 = adapter1.getLatestResponseText("bbx_r001");
  assert.ok(
    extracted1.includes("I seem to be encountering an error"),
    `Expected assistant error extracted cleanly instead of swallowed by lastUserTurn, got: ${JSON.stringify(extracted1)}`
  );

  // Case 2: Post-stream React/StyleX reply when user prompt bubble is collapsed/missing (lastUserTurn === null)
  const dom2 = new JSDOM(`<!doctype html><html><body>
    <main>
      <div class="x9f619 xeuugli assistant-reply">
        <p>Audit complete: server.py binds 127.0.0.1:8765 and passes all 12 checks cleanly.</p>
      </div>
      <div class="input-area-container"><div role="textbox" contenteditable="true"></div></div>
    </main>
  </body></html>`);
  const adapter2 = new DefaultDomAdapter(dom2.window.document);
  const extracted2 = adapter2.getLatestResponseText("bbx_missing_bubble");
  assert.ok(
    extracted2.includes("server.py binds 127.0.0.1:8765"),
    `Expected Pass 3b fallback to extract post-stream React/StyleX reply even with lastUserTurn=null, got: ${JSON.stringify(extracted2)}`
  );
  assert.ok(adapter2.getMainDomDiag().includes("mainL="));

  // Case 3: Multi-paragraph user prompt bubble containing AGENTS.md <ol><li> rules (912 chars)
  // MUST NEVER leak into Pass 3b or shadow a shorter 180-char assistant <blindbox_request> reply!
  const dom3 = new JSDOM(`<!doctype html><html><body>
    <main>
      <div class="x9f619 turn-wrapper">
        <div class="x9f619 user-bubble">
          <p>You are OrbitAgents, Protocol (job_id="job_r3" nonce="bbx_r003")</p>
          <p>[PROJECT RULES &amp; PERSISTENT MEMORY]</p>
          <ol>
            <li>1. Local-First Source of Truth</li>
            <li>2. **Scoped &amp; Auditable Autonomous CRUD (Sandboxed Worker Execution):** Chrome Web Worker được phép đề xuất và thực thi các thao tác CRUD có cấu trúc (&lt;blindbox_ops&gt;: create/update/patch/rename/delete) và tự yêu cầu đọc thêm tệp (&lt;blindbox_request&gt;). ${"a".repeat(600)}</li>
          </ol>
        </div>
        <div class="x9f619 assistant-reply">
          <p>&lt;blindbox_request job_id="job_r3" nonce="bbx_r003"&gt;&lt;read_file path="extension/manifest.json" /&gt;&lt;/blindbox_request&gt;</p>
        </div>
      </div>
      <div class="input-area-container"><div role="textbox" contenteditable="true"></div></div>
    </main>
  </body></html>`);
  const adapter3 = new DefaultDomAdapter(dom3.window.document);
  const extracted3 = adapter3.getLatestResponseText("bbx_r003");
  assert.ok(
    extracted3.includes('path="extension/manifest.json"'),
    `Expected assistant <blindbox_request>, NOT AGENTS.md user-bubble paragraph, got: ${JSON.stringify(extracted3.slice(0, 140))}`
  );
  assert.ok(
    !extracted3.includes("Scoped & Auditable Autonomous CRUD"),
    "AGENTS.md user-bubble paragraph must NEVER leak as assistant response"
  );

  // Case 4: Pre-stream DOM with <div>-per-paragraph user bubble (NO assistant reply yet!) + setLastSentPrompt
  // MUST return "" (empty), NEVER leaking a 912-char AGENTS.md <div>!
  const sentBody = `You are OrbitAgents, Protocol (job_id="job_r4" nonce="bbx_r004")\n2. **Scoped & Auditable Autonomous CRUD:** Chrome Web Worker rules ${"x".repeat(400)}`;
  const dom4 = new JSDOM(`<!doctype html><html><body>
    <main>
      <div class="x9f619 user-bubble">
        <div class="x9f619">You are OrbitAgents, Protocol (job_id="job_r4" nonce="bbx_r004")</div>
        <div class="x9f619">2. **Scoped &amp; Auditable Autonomous CRUD:** Chrome Web Worker rules ${"x".repeat(400)}</div>
      </div>
      <div class="input-area-container"><div role="textbox" contenteditable="true"></div></div>
    </main>
  </body></html>`);
  const adapter4 = new DefaultDomAdapter(dom4.window.document);
  adapter4.setLastSentPrompt(sentBody);
  assert.equal(
    adapter4.getLatestResponseText("bbx_r004"),
    "",
    "Pre-stream <div>-per-paragraph user bubble must return empty string, never leak prompt text"
  );
});

test("v3.9.0 DefaultDomAdapter restores KaTeX \\vert{} pipes inside open <blindbox_request>/<run_cmd> PowerShell tags", () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <main>
      <model-response>
        <message-content>
          <p>&lt;blindbox_request job_id="j_ps" nonce="bbx_ps1"&gt;&lt;run_cmd cmd="Get-ChildItem <span class="katex"><annotation encoding="application/x-tex">env:TEMP \\vert{} Select-Object Name; Write-Output </annotation></span>LASTEXITCODE" /&gt;&lt;/blindbox_request&gt;</p>
        </message-content>
      </model-response>
    </main>
  </body></html>`);
  const adapter = new DefaultDomAdapter(dom.window.document);
  const out = adapter.getLatestResponseText("bbx_ps1");
  assert.ok(out.includes("$env:TEMP | Select-Object Name; Write-Output $LASTEXITCODE"), `Expected clean PowerShell pipe, got: ${out}`);
  assert.ok(!out.includes("\\vert"), `Raw LaTeX \\vert leaked into XML tool call: ${out}`);
});

test("v3.9.0 waitForCompletion retries unsent composer (inLen=249) even when lingering spinner keeps isStreaming()=true", async () => {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <main>
        <div class="chat-history"></div>
        <div class="input-area-container">
          <div class="ql-editor" contenteditable="true" role="textbox">${"[SELF-HEAL RETRY] ".repeat(14)}</div>
          <button aria-label="Stop response" type="button">Stop</button>
        </div>
      </main>
    </body></html>`,
    { url: "https://gemini.google.com/app" }
  );
  const adapter = new DefaultDomAdapter(dom.window.document);
  let retryCalls = 0;
  const outcome = await waitForCompletion(adapter, {
    jobId: "job_unsent_249",
    delimiterNonce: "bbx_u249",
    debounceMs: 60,
    pollIntervalMs: 50,
    timeoutMs: 12_000,
    win: dom.window,
    MutationObserverCtor: dom.window.MutationObserver,
    onRetryUnsent: () => {
      retryCalls++;
      // Simulate successful Send click clearing composer and mounting real reply
      const ed = dom.window.document.querySelector(".ql-editor");
      ed.textContent = "";
      const stopBtn = dom.window.document.querySelector('button[aria-label="Stop response"]');
      stopBtn?.remove();
      const hist = dom.window.document.querySelector(".chat-history");
      hist.innerHTML = `<model-response><message-content><p>&lt;blindbox_out job_id="job_unsent_249" nonce="bbx_u249"&gt;Recovered!&lt;/blindbox_out&gt;&lt;blindbox_summary nonce="bbx_u249"&gt;- ok&lt;/blindbox_summary&gt;</p></message-content></model-response>`;
    },
  });
  assert.equal(retryCalls, 1, "Unsent composer guard must fire even while lingering Stop button reports isStreaming()=true");
  assert.equal(outcome.kind, "parsed");
  assert.equal(outcome.result.artifact, "Recovered!");
});

test("v3.9.0 NetTap detects Gemini 4 containsFallbackForSignedInNudge and classifies localized fallback as UPSTREAM_ERROR", async () => {
  const { createWrbParseState, feedGraphqlStreamChunk } = await import("../dist/lib/netTap.mjs");
  const st = createWrbParseState();
  const payload = JSON.stringify({
    data: {
      generate: {
        phase: "COMPLETED",
        conversationId: "c_fb123456",
        containsFallbackForSignedInNudge: true,
        turn: {
          response: {
            text: "Tôi là một mô hình ngôn ngữ nên điều đó nằm ngoài mục đích mà tôi được tạo ra.",
          },
        },
      },
    },
  });
  const wireChunk = `123\n[[4,[{"subscriptionId":"1","event":{"payloadJson":${JSON.stringify(payload)}}}]]]\n`;
  feedGraphqlStreamChunk(st, wireChunk);
  assert.equal(st.containsFallback, true, "feedGraphqlStreamChunk must detect containsFallbackForSignedInNudge");
  assert.ok(st.bestText.includes("mô hình ngôn ngữ"));

  const dom = new JSDOM(
    `<!doctype html><html><body><main><div class="chat-history"></div><div class="input-area-container"><div class="ql-editor" contenteditable="true" role="textbox"></div></div></main></body></html>`,
    { url: "https://gemini.google.com/app" }
  );
  const adapter = new DefaultDomAdapter(dom.window.document);
  const listeners = new Set();
  const mockNetTap = {
    getLatest: () => null,
    getRecent: () => [],
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispose: () => listeners.clear(),
  };
  const p = waitForCompletion(adapter, {
    jobId: "job_fb_vi",
    delimiterNonce: "bbx_fb12",
    debounceMs: 60,
    pollIntervalMs: 40,
    timeoutMs: 5_000,
    win: dom.window,
    netTap: mockNetTap,
    MutationObserverCtor: dom.window.MutationObserver,
  });
  setTimeout(() => {
    for (const fn of listeners) {
      fn({
        __orbitNetTap: true,
        kind: "done",
        reqId: 9,
        startedAt: Date.now(),
        text: st.bestText,
        thinkingChars: 0,
        bytes: 4096,
        endpoint: "executeGraphqlStream",
        isFallback: true,
      });
    }
  }, 30);
  const outcome = await p;
  assert.equal(outcome.kind, "alert", `Expected UPSTREAM_ERROR alert, got ${JSON.stringify(outcome)}`);
  assert.equal(outcome.alert.reason, "UPSTREAM_ERROR");
  assert.ok(outcome.alert.detail.includes("[containsFallback]"));
});

test("v3.9.0 DefaultDomAdapter & waitForCompletion NEVER leak Gemini 4 welcome/suggestion/Material-icon chrome into live stream preview", async () => {
  const { isGeminiWelcomeOrNavigationChrome } = await import("../dist/lib/domAdapter.mjs");
  const leakedSample = [
    "Chat",
    "Task",
    "code",
    "Kiểm thử OrbitAgents daemon",
    "prompt_suggestion",
    "Plan a day trip for me",
    "attach_file",
    "Build a weekly checklist from my routine",
  ].join("\n\n");
  assert.equal(
    isGeminiWelcomeOrNavigationChrome(leakedSample),
    true,
    "Must classify Gemini 4 welcome/suggestion/Material-icon dump as navigation chrome"
  );
  assert.equal(
    isGeminiWelcomeOrNavigationChrome("Here is the code analysis of server.py:\n- Binds 127.0.0.1:8765\n- Missing path containment"),
    false,
    "Real technical response must NOT be flagged as welcome chrome"
  );

  const dom = new JSDOM(
    `<!doctype html><html><body>
      <main>
        <div class="x9f619 zero-state-wrapper">
          <div><p>Chat</p><p>Task</p></div>
          <div><p>code</p><p>Kiểm thử OrbitAgents daemon</p></div>
          <div><p>prompt_suggestion</p><p>Plan a day trip for me</p></div>
          <div><p>attach_file</p><p>Build a weekly checklist from my routine</p></div>
        </div>
        <div class="input-area-container"><div class="ql-editor" contenteditable="true" role="textbox"></div></div>
      </main>
    </body></html>`,
    { url: "https://gemini.google.com/app#orbit_worker=1" }
  );
  const adapter = new DefaultDomAdapter(dom.window.document);
  assert.equal(
    adapter.getLatestResponseText("bbx_w99"),
    "",
    "Pass 3b on fresh /app welcome screen must return empty string instead of leaking prompt suggestions"
  );

  // Also ensure thinking-only STREAM_PROGRESS emits thinking_text cleanly with empty text_preview
  const sentMsgs = [];
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      sendMessage: (m) => {
        sentMsgs.push(m);
        return Promise.resolve();
      },
    },
  };
  try {
    const listeners = new Set();
    const mockNetTap = {
      getLatest: () => null,
      getRecent: () => [],
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      dispose: () => listeners.clear(),
    };
    const p = waitForCompletion(adapter, {
      jobId: "job_welcome_guard",
      delimiterNonce: "bbx_wg99",
      debounceMs: 40,
      pollIntervalMs: 30,
      timeoutMs: 4000,
      win: dom.window,
      netTap: mockNetTap,
      MutationObserverCtor: dom.window.MutationObserver,
    });
    setTimeout(() => {
      for (const fn of listeners) {
        fn({
          __orbitNetTap: true,
          kind: "chunk",
          reqId: 1,
          startedAt: Date.now(),
          text: "",
          thinkingChars: 42,
          thinkingText: "Analyzing server.py security boundaries",
          bytes: 512,
          endpoint: "executeGraphqlStream",
        });
      }
    }, 20);
    setTimeout(() => {
      for (const fn of listeners) {
        fn({
          __orbitNetTap: true,
          kind: "done",
          reqId: 1,
          startedAt: Date.now(),
          text: '<blindbox_out job_id="job_welcome_guard" nonce="bbx_wg99">Audit complete.</blindbox_out><blindbox_summary nonce="bbx_wg99">- Done</blindbox_summary>',
          thinkingChars: 42,
          thinkingText: "Analyzing server.py security boundaries",
          bytes: 1024,
          endpoint: "executeGraphqlStream",
        });
      }
    }, 160);
    const outcome = await p;
    assert.equal(outcome.kind, "parsed");
    assert.equal(outcome.result.artifact, "Audit complete.");
    const streamMsgs = sentMsgs.filter((m) => m.type === "STREAM_PROGRESS");
    assert.ok(streamMsgs.length >= 1, "Expected thinking STREAM_PROGRESS message");
    for (const sm of streamMsgs) {
      assert.ok(
        !String(sm.text_preview || "").includes("Plan a day trip") &&
          !String(sm.text_preview || "").includes("prompt_suggestion"),
        `Welcome chrome leaked into STREAM_PROGRESS: ${JSON.stringify(sm)}`
      );
    }
    assert.ok(
      streamMsgs.some((sm) => String(sm.thinking_text || "").includes("Analyzing server.py")),
      `Expected thinking_text preserved in STREAM_PROGRESS, got: ${JSON.stringify(streamMsgs)}`
    );
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test("v3.9.0 extractDomThinkingText rejects sidebar history titles, prompt echo lines, and Answer now pill", async () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <aside>
        <a href="/app/abc123456"><span>Kiểm tra Git và Manifest</span></a>
      </aside>
      <main>
        <user-query>
          <div class="query-text">Chạy 1 script Python kiểm tra unit test và static/index.html</div>
        </user-query>
        <model-thoughts>
          <button>Answer now</button>
          <p>Đang kiểm tra các lỗ hổng path traversal trong server.py</p>
        </model-thoughts>
        <button class="stop" aria-label="Stop response">Stop</button>
      </main>
    </body></html>`,
    { url: "https://gemini.google.com/app/liveconv123" }
  );

  const adapter = new DefaultDomAdapter(dom.window.document);
  adapter.setLastSentPrompt("Chạy 1 script Python kiểm tra unit test và static/index.html");

  const sentMsgs = [];
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      sendMessage: (m) => {
        sentMsgs.push(m);
        return Promise.resolve();
      },
    },
  };
  try {
    const listeners = new Set();
    const mockNetTap = {
      getLatest: () => null,
      getRecent: () => [],
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      dispose: () => listeners.clear(),
    };
    const p = waitForCompletion(adapter, {
      jobId: "job_think_filter",
      delimiterNonce: "bbx_tf01",
      debounceMs: 40,
      pollIntervalMs: 30,
      timeoutMs: 5000,
      win: dom.window,
      netTap: mockNetTap,
      MutationObserverCtor: dom.window.MutationObserver,
    });
    setTimeout(() => {
      for (const fn of listeners) {
        fn({
          __orbitNetTap: true,
          kind: "chunk",
          reqId: 1,
          startedAt: Date.now(),
          text: "",
          thinkingChars: 12,
          thinkingText: "",
          bytes: 256,
          endpoint: "executeGraphqlStream",
        });
      }
    }, 30);
    setTimeout(() => {
      for (const fn of listeners) {
        fn({
          __orbitNetTap: true,
          kind: "done",
          reqId: 1,
          startedAt: Date.now(),
          text: '<blindbox_out job_id="job_think_filter" nonce="bbx_tf01">OK</blindbox_out><blindbox_summary nonce="bbx_tf01">- OK</blindbox_summary>',
          thinkingChars: 55,
          thinkingText: "",
          bytes: 512,
          endpoint: "executeGraphqlStream",
        });
      }
    }, 180);
    const outcome = await p;
    assert.equal(outcome.kind, "parsed");
    const thoughtTexts = sentMsgs
      .filter((m) => m.type === "STREAM_PROGRESS")
      .map((m) => String(m.thinking_text || ""));
    assert.ok(
      thoughtTexts.some((t) => t.includes("Đang kiểm tra các lỗ hổng path traversal")),
      `Expected real model-thoughts text, got: ${JSON.stringify(thoughtTexts)}`
    );
    for (const t of thoughtTexts) {
      assert.ok(!t.includes("Kiểm tra Git và Manifest"), `Leaked sidebar title: ${t}`);
      assert.ok(!t.includes("Chạy 1 script Python"), `Leaked prompt echo: ${t}`);
      assert.ok(!/^answer now$/i.test(t.trim()), `Leaked Answer now pill: ${t}`);
    }
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test("v3.9.0 selectModelDetailed skips re-clicking already-selected effort option and waits for overlay close", async () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <button data-test-id="bard-mode-menu-button">Neon</button>
      <div class="cdk-overlay-container"></div>
    </body></html>`,
    { url: "https://gemini.google.com/app" }
  );
  const doc = dom.window.document;
  const picker = doc.querySelector('button[data-test-id="bard-mode-menu-button"]');
  const overlay = doc.querySelector(".cdk-overlay-container");
  let effortClicks = 0;

  picker.addEventListener("click", () => {
    overlay.innerHTML = `
      <div class="cdk-overlay-backdrop"></div>
      <div role="menu" class="mat-mdc-menu-panel">
        <button role="menuitem" id="think-btn">Thinking level</button>
      </div>
    `;
    const thinkBtn = doc.getElementById("think-btn");
    thinkBtn.addEventListener("click", () => {
      const sub = doc.createElement("div");
      sub.setAttribute("role", "menu");
      sub.innerHTML = `
        <button role="menuitemradio" aria-checked="true" id="eff-low">Low Fast and efficient</button>
        <button role="menuitemradio" aria-checked="false" id="eff-high">High Extra thorough</button>
      `;
      overlay.appendChild(sub);
      doc.getElementById("eff-low").addEventListener("click", () => {
        effortClicks++;
      });
    });
    const backdrop = overlay.querySelector(".cdk-overlay-backdrop");
    backdrop.addEventListener("click", () => {
      setTimeout(() => {
        overlay.innerHTML = "";
      }, 40);
    });
  });

  const adapter = new DefaultDomAdapter(doc);
  const res = await adapter.selectModelDetailed("Neon (Low)");
  assert.equal(res.ok, true);
  assert.equal(res.base_matched, true);
  assert.equal(res.effort_matched, true);
  assert.equal(res.verified_effort, "Low");
  assert.equal(effortClicks, 0, "Already-selected effort option must NOT be re-clicked");
  assert.ok(
    res.diag.includes("effort=already_selected/"),
    `Expected already_selected diag, got: ${res.diag}`
  );
  assert.equal(
    doc.querySelector(".cdk-overlay-backdrop"),
    null,
    "selectModelDetailed must wait for CDK overlay backdrop to close before returning"
  );
});

test("v4.0.0 4-layer UI chip filter blocks bare SVG/Canvas chips while preserving short plain Q&A answers ('0', '404', 'Có') and tagged <blindbox_out>SVG</blindbox_out>", async () => {
  // 1. Exact UI-chip classifier: rejects UI/code badges, preserves short real answers
  assert.equal(isGeminiUiChipText("SVG"), true);
  assert.equal(isGeminiUiChipText("HTML"), true);
  assert.equal(isGeminiUiChipText("Canvas"), true);
  assert.equal(isGeminiUiChipText("Code snippet"), true);
  assert.equal(isGeminiUiChipText("0"), false);
  assert.equal(isGeminiUiChipText("404"), false);
  assert.equal(isGeminiUiChipText("Có"), false);
  assert.equal(isGeminiUiChipText("OK"), false);
  assert.equal(isGeminiUiChipText("Yes"), false);
  assert.equal(isGeminiUiChipText("true"), false);

  // 2. DOM extractor: SVG preview card with <svg>+<button> inside <message-content> MUST NOT leak "SVG"
  const domSvg = new JSDOM(
    `<!DOCTYPE html><html><body><main>
      <user-query><div class="query-text">Build WIREFORGE workbench</div></user-query>
      <model-response>
        <message-content>
          <div class="code-block"><span>SVG</span><button>Copy</button><svg><rect width="10" height="10"></rect></svg></div>
        </message-content>
      </model-response>
    </main></body></html>`,
    { url: "https://gemini.google.com/app/conv_svg" }
  );
  const svgAdapter = new DefaultDomAdapter(domSvg.window.document);
  assert.equal(
    svgAdapter.getLatestResponseText("bbx_svg1"),
    "",
    "DOM items extractor must reject bare 'SVG' preview chip inside <message-content>"
  );

  // 3. DOM extractor: plain short Q&A answer ("0" and "Có") MUST still extract cleanly!
  const domShort = new JSDOM(
    `<!DOCTYPE html><html><body><main>
      <user-query><div class="query-text">exit code mấy?</div></user-query>
      <model-response><message-content><p>0</p></message-content></model-response>
    </main></body></html>`,
    { url: "https://gemini.google.com/app/conv_zero" }
  );
  const shortAdapter = new DefaultDomAdapter(domShort.window.document);
  assert.equal(shortAdapter.getLatestResponseText("bbx_zero"), "0");

  // 4. NetTap processSession: rejects ALL-CAPS enum/UI-badge "SVG" & "COMPLETED", keeps "0" and "Có"
  const psBad = createWrbParseState();
  feedProcessSessionChunk(psBad, JSON.stringify({ content: "SVG", status: "COMPLETED" }) + "\n");
  assert.equal(psBad.bestText, "", "processSession must reject ALL-CAPS enum/UI token 'SVG'");

  const psZero = createWrbParseState();
  feedProcessSessionChunk(psZero, JSON.stringify({ responseText: "0", status: "COMPLETED" }) + "\n");
  assert.equal(psZero.bestText, "0", "processSession must keep legitimate short numeric answer '0'");

  // 5. waitForCompletion: NetTap done with bare "SVG" is NOT accepted as success, while plain "0" and <blindbox_out>SVG</blindbox_out> BOTH resolve cleanly!
  const runNetOnly = async (textPayload) => {
    const domW = new JSDOM(`<!DOCTYPE html><html><body><main></main></body></html>`, {
      url: "https://gemini.google.com/app/conv_net",
    });
    const listeners = new Set();
    const mockNetTap = {
      getLatest: () => null,
      getRecent: () => [],
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      dispose: () => listeners.clear(),
    };
    const p = waitForCompletion(new DefaultDomAdapter(domW.window.document), {
      jobId: "job_qa",
      delimiterNonce: "bbx_qa01",
      debounceMs: 30,
      pollIntervalMs: 25,
      timeoutMs: 350,
      win: domW.window,
      netTap: mockNetTap,
      MutationObserverCtor: domW.window.MutationObserver,
    });
    setTimeout(() => {
      for (const fn of listeners) {
        fn({
          __orbitNetTap: true,
          kind: "done",
          reqId: 1,
          startedAt: Date.now(),
          text: textPayload,
          thinkingChars: 0,
          bytes: textPayload.length,
          endpoint: "StreamGenerate",
        });
      }
    }, 20);
    return await p;
  };

  const resZero = await runNetOnly("0");
  assert.equal(resZero.kind, "parsed");
  assert.equal(resZero.result.artifact, "0", "Plain Q&A answer '0' must resolve immediately without retry loop");

  const resTaggedSvg = await runNetOnly('<blindbox_out job_id="job_qa" nonce="bbx_qa01">SVG</blindbox_out><blindbox_summary nonce="bbx_qa01">- 1 word</blindbox_summary>');
  assert.equal(resTaggedSvg.kind, "parsed");
  assert.equal(resTaggedSvg.result.artifact, "SVG", "Explicit <blindbox_out>SVG</blindbox_out> must still pass");

  const resBareSvg = await runNetOnly("SVG");
  assert.notEqual(resBareSvg.kind, "parsed", "Bare untagged UI chip 'SVG' must NEVER resolve as parsed success");
});

test("v4.0.0 feedProcessSessionChunk balanced-bracket scanner extracts base64 protobuf c_<hex> CID across concatenated WebChannel frames", () => {
  const st = createWrbParseState();
  // Real Google WebChannel multi-frame chunk where `]]]14` & `]]]114` have NO newline separator
  const wire =
    '14\n[[1,["noop"]]]14\n[[2,["CgA="]]]114\n[[3,["EkwIATpICkYIABImCiQ5MzY5YjBlNS00MGE5LTQ2NzgtOWZiMC1mOTM3ZjcwMWNlNDgiGiIYEhYKEmNfNjQwYjM2MzNiN2Q5ZTZjNRIA"]]]';
  const changed = feedProcessSessionChunk(st, wire);
  assert.equal(changed, true, "Extracting conversationCtx from base64 protobuf must mark state changed");
  assert.ok(st.conversationCtx, "conversationCtx must be populated from base64 protobuf");
  assert.equal(st.conversationCtx[0], "c_640b3633b7d9e6c5");

  // v4.0.0 UTF-8 & prompt-echo guard: base64 protobuf frames containing Vietnamese UTF-8 or echoed
  // `<blindbox_request>` tags must ONLY populate `conversationCtx`, NEVER overwrite `bestText`
  // (prevents Latin-1 mojibake like `Giai Äoáº¡n` AND prevents +16 prompt-echo tool loops!).
  const stProto = createWrbParseState();
  const vietEcho =
    'c_deadbeef12345678 Continuing this local workspace task from saved tool results: <blindbox_request job_id="job_x" nonce="bbx_1"><update_plan steps="Giai đoạn 0: Kiểm kê môi trường:in_progress" /></blindbox_request>';
  const b64Viet = Buffer.from(vietEcho, "utf8").toString("base64");
  feedProcessSessionChunk(stProto, `${b64Viet.length + 12}\n[[4,["${b64Viet}"]]]`);
  assert.equal(stProto.conversationCtx?.[0], "c_deadbeef12345678");
  assert.equal(stProto.bestText, "", "Raw protobuf base64 must NEVER populate bestText");
});

test("v4.0.0 waitForCompletion tracks multi-reqId executeGraphqlStream bytes independently and ignores batchexecute clobbering", async () => {
  const domW = new JSDOM(
    `<!DOCTYPE html><html><body><main><button aria-label="Stop response">Stop</button></main></body></html>`,
    { url: "https://gemini.google.com/app/conv_multi_gql" }
  );
  const listeners = new Set();
  const mockNetTap = {
    getLatest: () => null,
    getRecent: () => [],
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispose: () => listeners.clear(),
  };
  const p = waitForCompletion(new DefaultDomAdapter(domW.window.document), {
    jobId: "job_gql_multi",
    delimiterNonce: "bbx_gql1",
    debounceMs: 30,
    pollIntervalMs: 25,
    timeoutMs: 1200,
    win: domW.window,
    netTap: mockNetTap,
    MutationObserverCtor: domW.window.MutationObserver,
  });
  // Req 1 sends 58KB ROUTED metadata; Req 2 starts at 0B and later delivers final tagged output
  setTimeout(() => {
    for (const fn of listeners) {
      fn({
        __orbitNetTap: true,
        kind: "chunk",
        reqId: 1,
        startedAt: Date.now(),
        text: "",
        thinkingChars: 0,
        bytes: 58876,
        endpoint: "executeGraphqlStream",
      });
      fn({
        __orbitNetTap: true,
        kind: "start",
        reqId: 2,
        startedAt: Date.now(),
        text: "",
        thinkingChars: 0,
        bytes: 0,
        endpoint: "executeGraphqlStream",
      });
      fn({
        __orbitNetTap: true,
        kind: "chunk",
        reqId: 2,
        startedAt: Date.now(),
        text: "",
        thinkingChars: 0,
        bytes: 512,
        endpoint: "executeGraphqlStream",
      });
      // Interleaved batchexecute done must NOT break live stream
      fn({
        __orbitNetTap: true,
        kind: "done",
        reqId: 3,
        startedAt: Date.now(),
        text: "",
        thinkingChars: 0,
        bytes: 143,
        endpoint: "batchexecute:PCck7e",
      });
    }
  }, 20);
  setTimeout(() => {
    for (const fn of listeners) {
      fn({
        __orbitNetTap: true,
        kind: "done",
        reqId: 2,
        startedAt: Date.now(),
        text: '<blindbox_out job_id="job_gql_multi" nonce="bbx_gql1">MULTI_GQL_OK</blindbox_out><blindbox_summary nonce="bbx_gql1">- ok</blindbox_summary>',
        thinkingChars: 0,
        bytes: 1024,
        endpoint: "executeGraphqlStream",
      });
    }
  }, 70);
  const res = await p;
  assert.equal(res.kind, "parsed");
  assert.equal(res.result.artifact, "MULTI_GQL_OK");
});

test("v4.0.0 parseWorkerResponse matches each <blindbox_request> pair cleanly: collapses 2x identical blocks and preserves distinct blocks", async () => {
  const { parseWorkerResponse } = await import("../dist/lib/delimiter.mjs");
  // 1. Exact duplicate <blindbox_request> blocks (e.g. echoed stream) collapse to 1x instead of running 2x tools
  const dupEcho = [
    '<blindbox_request job_id="job_dup1" nonce="bbx_dup1">',
    '<read_skill name="windows-ops" />',
    '<web_fetch url="https://docs.python.org/3/library/zlib.html" />',
    "</blindbox_request>",
    "echoed noise in between",
    '<blindbox_request job_id="job_dup1" nonce="bbx_dup1">',
    '<read_skill name="windows-ops" />',
    '<web_fetch url="https://docs.python.org/3/library/zlib.html" />',
    "</blindbox_request>",
  ].join("\n");
  const rDup = parseWorkerResponse(dupEcho, "job_dup1", "bbx_dup1", false);
  assert.equal(rDup.kind, "request");
  assert.equal(
    (rDup.requestXml.match(/<read_skill/g) || []).length,
    1,
    `Duplicate <blindbox_request> must collapse to 1x, got: ${rDup.requestXml}`
  );
  assert.ok(!rDup.requestXml.includes("echoed noise"), "Must not scoop prose between blocks");

  // 2. Two genuinely distinct <blindbox_request> blocks in one turn are BOTH kept cleanly
  const multiDistinct = [
    '<blindbox_request job_id="job_dup2" nonce="bbx_dup2"><update_plan steps="Step 1:done|Step 2:in_progress" /></blindbox_request>',
    "Now reading file:",
    '<blindbox_request job_id="job_dup2" nonce="bbx_dup2"><read_file path="app.py" /></blindbox_request>',
  ].join("\n");
  const rMulti = parseWorkerResponse(multiDistinct, "job_dup2", "bbx_dup2", false);
  assert.equal(rMulti.kind, "request");
  assert.ok(rMulti.requestXml.includes("<update_plan"), "First block preserved");
  assert.ok(rMulti.requestXml.includes("<read_file"), "Second block preserved");
  assert.ok(!rMulti.requestXml.includes("Now reading file:"), "Intervening prose stripped");
});

test("v4.0.0 waitForCompletion locks active-turn netCid against background executeQuery/multi-watch old conversation IDs", async () => {
  const dom = new JSDOM(
    `<!doctype html><html><body><main><div class="chat-history"></div><div class="input-area-container"><button aria-label="Stop response">Stop</button><div class="ql-editor" contenteditable="true" role="textbox"></div></div></main></body></html>`,
    { url: "https://gemini.google.com/app" }
  );
  const adapter = new DefaultDomAdapter(dom.window.document);
  const listeners = new Set();
  const mockNetTap = {
    getLatest: () => null,
    getRecent: () => [],
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispose: () => listeners.clear(),
  };
  const keepaliveLogs = [];
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      sendMessage: (msg) => {
        if (msg?.type === "CONTENT_KEEPALIVE" && typeof msg.diag === "string") {
          keepaliveLogs.push(msg.diag);
        }
        return Promise.resolve();
      },
    },
  };
  try {
    const p = waitForCompletion(adapter, {
      jobId: "job_cid_lock",
      delimiterNonce: "bbx_cid1",
      debounceMs: 60,
      pollIntervalMs: 30,
      timeoutMs: 5_000,
      win: dom.window,
      netTap: mockNetTap,
      MutationObserverCtor: dom.window.MutationObserver,
    });
    setTimeout(() => {
      for (const fn of listeners) {
        // Active turn's executeGraphqlStream issues fresh cid `c_fresh_turn_11`
        fn({
          __orbitNetTap: true,
          kind: "chunk",
          reqId: 10,
          startedAt: Date.now(),
          text: "",
          thinkingChars: 0,
          bytes: 256,
          endpoint: "executeGraphqlStream",
          conversationCtx: ["c_fresh_turn_11", "", ""],
        });
        // Background sidebar multi-watch & executeQuery emit stale old cid `c_old_sidebar_05`
        fn({
          __orbitNetTap: true,
          kind: "chunk",
          reqId: 11,
          startedAt: Date.now(),
          text: "",
          thinkingChars: 0,
          bytes: 1200,
          endpoint: "multi-watch",
          conversationCtx: ["c_old_sidebar_05", "", ""],
        });
        fn({
          __orbitNetTap: true,
          kind: "chunk",
          reqId: 12,
          startedAt: Date.now(),
          text: "",
          thinkingChars: 0,
          bytes: 1200,
          endpoint: "batchexecute:executeQuery",
          conversationCtx: ["c_old_sidebar_05", "", ""],
        });
      }
    }, 20);
    setTimeout(() => {
      for (const fn of listeners) {
        fn({
          __orbitNetTap: true,
          kind: "done",
          reqId: 10,
          startedAt: Date.now(),
          text: '<blindbox_out job_id="job_cid_lock" nonce="bbx_cid1">CID_LOCK_OK</blindbox_out><blindbox_summary nonce="bbx_cid1">- ok</blindbox_summary>',
          thinkingChars: 0,
          bytes: 512,
          endpoint: "executeGraphqlStream",
        });
      }
    }, 60);
    const res = await p;
    assert.equal(res.kind, "parsed");
    assert.equal(res.result.artifact, "CID_LOCK_OK");
    const doneDiag = keepaliveLogs.find((l) => l.includes("job_wait(DONE:"));
    assert.ok(doneDiag && doneDiag.includes("cid=c_fresh_turn_11"), `Expected locked cid=c_fresh_turn_11, got: ${doneDiag}`);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test("v4.0.0 rejects Vietnamese 'Gemini là một AI và có thể mắc sai sót.' disclaimer, reads Canvas immersive-editor, and rescues Canvas-hijacked <blindbox_ops> via post-stream 0-quota hNvQHb without double-unescaping", async () => {
  const { isUiStatusChromeText } = await import("../dist/lib/domAdapter.mjs");
  assert.equal(
    isUiStatusChromeText("Gemini là một AI và có thể mắc sai sót."),
    true,
    "Vietnamese Gemini footer disclaimer must be filtered as UI chrome"
  );
  assert.equal(
    isUiStatusChromeText("Gemini is AI and can make mistakes."),
    true,
    "English Gemini footer disclaimer must be filtered as UI chrome"
  );

  // 1. Pass 1b extracts `<blindbox_ops>` from Gemini Canvas `immersive-editor .cm-content` when `<message-content>` collapses to "SVG"
  const domCanvas = new JSDOM(
    `<!doctype html><html><body><main>
      <div class="chat-history">
        <user-query><div class="query-text">Build WireForge</div></user-query>
        <model-response><message-content><p>SVG</p></message-content></model-response>
      </div>
      <immersive-editor><div class="cm-content">&lt;blindbox_ops job_id="job_cv1" nonce="bbx_cv1"&gt;&lt;file_write path="app.py" op="create"&gt;print("ok")&lt;/file_write&gt;&lt;/blindbox_ops&gt;&lt;blindbox_summary nonce="bbx_cv1"&gt;- ok&lt;/blindbox_summary&gt;</div></immersive-editor>
      <hallucination-disclaimer><p>Gemini là một AI và có thể mắc sai sót.</p></hallucination-disclaimer>
    </main></body></html>`,
    { url: "https://gemini.google.com/app/cv123456" }
  );
  const canvasAdapter = new DefaultDomAdapter(domCanvas.window.document);
  const extractedCanvas = canvasAdapter.getLatestResponseText("bbx_cv1");
  assert.ok(extractedCanvas.includes("<blindbox_ops") && extractedCanvas.includes('path="app.py"'), `Expected Canvas immersive-editor extraction, got: ${extractedCanvas}`);

  // 2. Post-stream 0-quota `hNvQHb` rescues full response when Canvas hides `<message-content>` ("SVG") with no DOM editor mounted,
  //    preserving Python `\\n` literal escapes verbatim (no double-unescaping!) and never falling back to the Vietnamese disclaimer.
  const dom = new JSDOM(
    `<!doctype html><html><head><script>window.WIZ_global_data={"SNlM0e":"tok_abc","cfb2h":"bl_1","FdrFJe":"fsid_1"};</script></head><body><main>
      <div class="chat-history">
        <user-query><div class="query-text">Build WireForge</div></user-query>
        <model-response><message-content><p>&lt;blindbox_ops job_id="job_cv2" nonce="bbx_cv2"&gt;&lt;file_write path="backend/protocol.py" op="create"&gt;${"# comment line\n".repeat(40)}</p></message-content></model-response>
      </div>
      <div class="input-area-container"><button aria-label="Ngừng tạo câu trả lời">Stop</button><div class="ql-editor" contenteditable="true" role="textbox"></div></div>
      <p>Gemini là một AI và có thể mắc sai sót.</p>
    </main></body></html>`,
    { url: "https://gemini.google.com/app#orbit_worker=1" }
  );
  const fullServerReply =
    '````xml\n<blindbox_ops job_id="job_cv2" nonce="bbx_cv2">\n<file_write path="backend/protocol.py" op="create">\ndef fmt(lines):\n    return "\\n".join(lines)\n</file_write>\n</blindbox_ops>\n<blindbox_summary nonce="bbx_cv2">- Created backend/protocol.py</blindbox_summary>\n````';
  const wrbInner = JSON.stringify([
    null,
    ["c_97459f0c81355b3f", "r_abc"],
    null,
    null,
    [["rc_abc", [fullServerReply]]],
  ]);
  const wrbOuter = JSON.stringify([["wrb.fr", "hNvQHb", wrbInner, null, null, null, "generic"]]);
  const fakeRpcBody = `)]}'\n\n${wrbOuter.length}\n${wrbOuter}\n`;
  let rpcCalls = 0;
  dom.window.fetch = async (url) => {
    if (String(url).includes("rpcids=hNvQHb")) {
      rpcCalls++;
      return { ok: true, status: 200, text: async () => fakeRpcBody };
    }
    return { ok: false, status: 404, text: async () => "" };
  };
  const adapter = new DefaultDomAdapter(dom.window.document);
  const listeners = new Set();
  const mockNetTap = {
    getLatest: () => null,
    getRecent: () => [],
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispose: () => listeners.clear(),
  };
  const p = waitForCompletion(adapter, {
    jobId: "job_cv2",
    delimiterNonce: "bbx_cv2",
    debounceMs: 120,
    pollIntervalMs: 40,
    timeoutMs: 6_000,
    win: dom.window,
    netTap: mockNetTap,
    MutationObserverCtor: dom.window.MutationObserver,
  });
  // Emit processSession cid, then simulate Canvas collapsing <message-content> to "SVG" & stream ending
  setTimeout(() => {
    for (const fn of listeners) {
      fn({
        __orbitNetTap: true,
        kind: "chunk",
        reqId: 1,
        startedAt: Date.now(),
        text: "",
        thinkingChars: 0,
        bytes: 1_670_612,
        endpoint: "processSession",
        conversationCtx: ["c_97459f0c81355b3f", "r_abc", ""],
      });
    }
    const mc = dom.window.document.querySelector("message-content");
    if (mc) mc.innerHTML = "<p>SVG</p>";
    const stopBtn = dom.window.document.querySelector('button[aria-label="Ngừng tạo câu trả lời"]');
    stopBtn?.remove();
  }, 80);
  const outcome = await p;
  assert.ok(rpcCalls >= 1, "Post-stream 0-quota hNvQHb recovery must fire on Canvas-hijacked incomplete stream");
  assert.equal(outcome.kind, "parsed", `Expected parsed ops from hNvQHb, got: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.result.kind, "ops");
  assert.ok(
    outcome.result.opsXml.includes('return "\\n".join(lines)'),
    `Python \\n escape must NOT be double-unescaped, got: ${outcome.result.opsXml}`
  );
});

test("v4.0.0 post-stream hNvQHb rescue waits across Attempt 1 (1167) -> Attempt 2 (200 OK) without premature FORMAT_ERROR even after stale lastMutationAt", async () => {
  const dom = new JSDOM(
    `<!doctype html><html><head><script>window.WIZ_global_data={"SNlM0e":"tok_retry","cfb2h":"bl_2","FdrFJe":"fsid_2"};</script></head><body><main>
      <div class="chat-history">
        <user-query><div class="query-text">Write index.html</div></user-query>
        <model-response><message-content><p>&lt;blindbox_ops job_id="job_cv3" nonce="bbx_cv3"&gt;&lt;file_write path="static/index.html" op="create"&gt;${"<!-- line -->\n".repeat(40)}</p></message-content></model-response>
      </div>
      <div class="input-area-container"><button aria-label="Ngừng tạo câu trả lời">Stop</button><div class="ql-editor" contenteditable="true" role="textbox"></div></div>
    </main></body></html>`,
    { url: "https://gemini.google.com/app#orbit_worker=1" }
  );
  const fullReply =
    '````xml\n<blindbox_ops job_id="job_cv3" nonce="bbx_cv3">\n<file_write path="static/index.html" op="create"><html><body>OK</body></html></file_write>\n</blindbox_ops>\n<blindbox_summary nonce="bbx_cv3">- Created static/index.html</blindbox_summary>\n````';
  const wrbInner = JSON.stringify([
    null,
    ["c_90b5c652fa986d1e", "r_r2"],
    null,
    null,
    [["rc_r2", [fullReply]]],
  ]);
  const wrbOuter = JSON.stringify([["wrb.fr", "hNvQHb", wrbInner, null, null, null, "generic"]]);
  const fakeRpcOk = `)]}'\n\n${wrbOuter.length}\n${wrbOuter}\n`;
  let rpcCalls = 0;
  dom.window.fetch = async (url) => {
    if (String(url).includes("rpcids=hNvQHb")) {
      rpcCalls++;
      if (rpcCalls === 1) {
        // Attempt 1 arrives while Google is still committing a 12.85 MB turn -> BardErrorInfo 1167
        return { ok: true, status: 200, text: async () => `)]}'\n\n30\n[["wrb.fr","hNvQHb",null,null,null,[1167]]]\n` };
      }
      return { ok: true, status: 200, text: async () => fakeRpcOk };
    }
    return { ok: false, status: 404, text: async () => "" };
  };
  const adapter = new DefaultDomAdapter(dom.window.document);
  const listeners = new Set();
  const mockNetTap = {
    getLatest: () => null,
    getRecent: () => [],
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispose: () => listeners.clear(),
  };
  // Even with a tight malformedGraceMs (400ms), post-stream hNvQHb retry schedule MUST hold off
  // FORMAT_ERROR until Attempt 2 (~2.5s) succeeds instead of aborting after Attempt 1 (1167)!
  const p = waitForCompletion(adapter, {
    jobId: "job_cv3",
    delimiterNonce: "bbx_cv3",
    debounceMs: 100,
    malformedGraceMs: 400,
    pollIntervalMs: 50,
    timeoutMs: 8_000,
    win: dom.window,
    netTap: mockNetTap,
    MutationObserverCtor: dom.window.MutationObserver,
  });
  setTimeout(() => {
    for (const fn of listeners) {
      fn({
        __orbitNetTap: true,
        kind: "chunk",
        reqId: 1,
        startedAt: Date.now(),
        text: "",
        thinkingChars: 0,
        bytes: 12_854_014,
        endpoint: "processSession",
        conversationCtx: ["c_90b5c652fa986d1e", "r_r2", ""],
      });
    }
    const mc = dom.window.document.querySelector("message-content");
    if (mc) mc.innerHTML = "<p>SVG</p>";
    const stopBtn = dom.window.document.querySelector('button[aria-label="Ngừng tạo câu trả lời"]');
    stopBtn?.remove();
  }, 150);
  const outcome = await p;
  assert.equal(rpcCalls, 2, `Expected hNvQHb Attempt 1 (1167) -> Attempt 2 (200 OK), got ${rpcCalls} call(s)`);
  assert.equal(outcome.kind, "parsed", `Expected parsed ops on Attempt 2, got: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.result.kind, "ops");
  assert.ok(outcome.result.opsXml.includes("static/index.html"));
});

test("v4.0.0 DOM-blanked processSession stream keeps streaming alive during wire bursts and rescues via hNvQHb after wire ends", async () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><head><script>window.WIZ_global_data={"SNlM0e":"tok_blank:1","cfb2h":"boq_x","FdrFJe":"999"};</script></head><body><main>
      <button aria-label="Ngừng tạo câu trả lời">Stop</button>
    </main></body></html>`,
    { url: "https://gemini.google.com/app#orbit_worker=1" }
  );
  const fullReply =
    '````xml\n<blindbox_ops job_id="job_blk1" nonce="bbx_blk1">\n<file_write path="backend/server.py" op="create">def do_POST(self): pass</file_write>\n</blindbox_ops>\n<blindbox_summary nonce="bbx_blk1">- Created backend/server.py</blindbox_summary>\n````';
  const wrbInner = JSON.stringify([
    null,
    ["c_00b11bf7c64e019d", "r_b1"],
    null,
    null,
    [["rc_b1", [fullReply]]],
  ]);
  const wrbOuter = JSON.stringify([["wrb.fr", "hNvQHb", wrbInner, null, null, null, "generic"]]);
  const fakeRpcOk = `)]}'\n\n${wrbOuter.length}\n${wrbOuter}\n`;
  let wireFinished = false;
  let rpcCallsAfterWire = 0;
  dom.window.fetch = async (url) => {
    if (String(url).includes("rpcids=hNvQHb")) {
      if (!wireFinished) {
        return { ok: true, status: 200, text: async () => `)]}'\n\n30\n[["wrb.fr","hNvQHb",null,null,null,[1167]]]\n` };
      }
      rpcCallsAfterWire++;
      return { ok: true, status: 200, text: async () => fakeRpcOk };
    }
    return { ok: false, status: 404, text: async () => "" };
  };
  const adapter = new DefaultDomAdapter(dom.window.document);
  const listeners = new Set();
  const mockNetTap = {
    getLatest: () => null,
    getRecent: () => [],
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispose: () => listeners.clear(),
  };
  const emitChunk = (bytes) => {
    for (const fn of listeners) {
      fn({
        __orbitNetTap: true,
        kind: "chunk",
        reqId: 1,
        startedAt: Date.now(),
        text: "",
        thinkingChars: 0,
        bytes,
        endpoint: "processSession",
        conversationCtx: ["c_00b11bf7c64e019d", "r_b1", ""],
      });
    }
  };
  const p = waitForCompletion(adapter, {
    jobId: "job_blk1",
    delimiterNonce: "bbx_blk1",
    debounceMs: 80,
    malformedGraceMs: 400,
    pollIntervalMs: 50,
    timeoutMs: 12_000,
    win: dom.window,
    netTap: mockNetTap,
    MutationObserverCtor: dom.window.MutationObserver,
  });
  // Simulate Angular blanking the DOM at 120ms while processSession keeps pouring chunks until 1.2s
  setTimeout(() => {
    dom.window.document.querySelector('button[aria-label="Ngừng tạo câu trả lời"]')?.remove();
    emitChunk(45_000);
  }, 120);
  setTimeout(() => emitChunk(120_000), 400);
  setTimeout(() => emitChunk(250_000), 800);
  setTimeout(() => {
    emitChunk(300_000);
    wireFinished = true;
  }, 1_150);
  const outcome = await p;
  assert.ok(rpcCallsAfterWire >= 1, `Expected post-wire hNvQHb call after wire finished, got ${rpcCallsAfterWire}`);
  assert.equal(outcome.kind, "parsed", `Expected parsed ops after DOM-blanked wire completion, got: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.result.kind, "ops");
  assert.ok(outcome.result.opsXml.includes("backend/server.py"));
});

test("v4.0.0 deadProcessSessionSocket fast-fails 267B zombie stream with mr=0 even when spinner mutates DOM", async () => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body><main>
      <div class="query-text">Huge prompt</div>
      <div class="spinner-tick">tick0</div>
      <button aria-label="Ngừng tạo câu trả lời">Stop</button>
    </main></body></html>`,
    { url: "https://gemini.google.com/app#orbit_worker=1" }
  );
  const adapter = new DefaultDomAdapter(dom.window.document);
  const listeners = new Set();
  const mockNetTap = {
    getLatest: () => null,
    getRecent: () => [],
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispose: () => listeners.clear(),
  };
  let tick = 0;
  const spinnerInterval = setInterval(() => {
    const sp = dom.window.document.querySelector(".spinner-tick");
    if (sp) sp.textContent = `tick${++tick}`;
  }, 80);
  const p = waitForCompletion(adapter, {
    jobId: "job_zmb1",
    delimiterNonce: "bbx_zmb1",
    debounceMs: 60,
    pollIntervalMs: 40,
    timeoutMs: 10_000,
    isUltraDeepThinking: true,
    deadProcessSessionLimitMs: 320,
    win: dom.window,
    netTap: mockNetTap,
    MutationObserverCtor: dom.window.MutationObserver,
  });
  // Emit processSession start + 267B conversation ACK + periodic 89B keepalives (exact Profile 3 zombie trace)
  setTimeout(() => {
    for (const fn of listeners) {
      fn({
        __orbitNetTap: true,
        kind: "start",
        reqId: 1,
        startedAt: Date.now(),
        text: "",
        thinkingChars: 0,
        bytes: 0,
        endpoint: "processSession",
      });
      fn({
        __orbitNetTap: true,
        kind: "chunk",
        reqId: 1,
        startedAt: Date.now(),
        text: "",
        thinkingChars: 0,
        bytes: 267,
        endpoint: "processSession",
        conversationCtx: ["c_45967bd29bd0df4d", "", ""],
      });
    }
  }, 40);
  const keepaliveInterval = setInterval(() => {
    for (const fn of listeners) {
      fn({
        __orbitNetTap: true,
        kind: "chunk",
        reqId: 1,
        startedAt: Date.now(),
        text: "",
        thinkingChars: 0,
        bytes: 89,
        endpoint: "processSession",
      });
    }
  }, 110);
  const outcome = await p;
  clearInterval(spinnerInterval);
  clearInterval(keepaliveInterval);
  assert.equal(outcome.kind, "alert", `Expected STREAM_STALL alert, got: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.alert.reason, "STREAM_STALL");
  assert.ok(outcome.alert.detail.includes("netEp=processSession"), `Expected processSession in detail, got: ${outcome.alert.detail}`);
});

test("v4.1.0 preferPristineNetTap chooses raw wire <blindbox_ops> over KaTeX-corrupted DOM text", async () => {
  const pristineJs = [
    "function fmt(a, b) {",
    "  // preserve comment newline",
    "  const s = `${a || 'x'} - ${b || 'y'}`;",
    "  return s;",
    "}",
  ].join("\n");
  const pristineWire =
    `<blindbox_ops job_id="job_katex" nonce="bbx_katex410"><file_write path="static/app.js" op="create">${pristineJs}</file_write></blindbox_ops>` +
    `<blindbox_summary nonce="bbx_katex410">- wrote static/app.js</blindbox_summary>`;
  // Simulate KaTeX-mangled DOM where `||` became `\vert` and newlines collapsed around `${...}`
  const corruptedDom =
    `<blindbox_ops job_id="job_katex" nonce="bbx_katex410"><file_write path="static/app.js" op="create">` +
    `function fmt(a, b) { // preserve comment newline const s = \`\${a \\vert\\vert 'x'} - \${b \\vert\\vert 'y'}\`; return s; }` +
    `</file_write></blindbox_ops><blindbox_summary nonce="bbx_katex410">- wrote static/app.js</blindbox_summary>`;

  const dom = new JSDOM(
    `<!DOCTYPE html><html><body><main>
      <model-response><div class="markdown"></div></model-response>
      <button aria-label="Stop response">Stop</button>
    </main></body></html>`,
    { url: "https://gemini.google.com/app/c_katex410#orbit_worker=1" }
  );
  const adapter = new DefaultDomAdapter(dom.window.document);
  const listeners = new Set();
  const mockNetTap = {
    getLatest: () => null,
    getRecent: () => [],
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispose: () => listeners.clear(),
  };
  const p = waitForCompletion(adapter, {
    jobId: "job_katex",
    delimiterNonce: "bbx_katex410",
    debounceMs: 60,
    pollIntervalMs: 30,
    timeoutMs: 5_000,
    win: dom.window,
    netTap: mockNetTap,
    MutationObserverCtor: dom.window.MutationObserver,
  });
  setTimeout(() => {
    const md = dom.window.document.querySelector(".markdown");
    if (md) md.textContent = corruptedDom;
    for (const fn of listeners) {
      fn({
        __orbitNetTap: true,
        kind: "start",
        reqId: 1,
        startedAt: Date.now(),
        text: "",
        thinkingChars: 0,
        bytes: 0,
        endpoint: "processSession",
      });
      fn({
        __orbitNetTap: true,
        kind: "chunk",
        reqId: 1,
        startedAt: Date.now(),
        text: pristineWire,
        thinkingChars: 0,
        bytes: pristineWire.length,
        endpoint: "processSession",
      });
    }
    // Remove Stop button BEFORE netDone fires, simulating DOM finishing slightly ahead of HTTP EOF
    dom.window.document.querySelector("button")?.remove();
  }, 50);

  const outcome = await p;
  assert.equal(outcome.kind, "parsed", `Expected parsed outcome, got: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.result.kind, "ops");
  assert.ok(!outcome.result.opsXml.includes("\\vert"), `Must NOT leak KaTeX \\vert from DOM: ${outcome.result.opsXml}`);
  assert.ok(outcome.result.opsXml.includes("// preserve comment newline\n  const s = `${a || 'x'}"), `Expected pristine raw wire newlines & ||: ${outcome.result.opsXml}`);
});
