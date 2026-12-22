import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { executeFollowupTurn, executeWorkerJob, waitForCompletion } from "../dist/lib/contentPipeline.mjs";
import { computeSha256Hex } from "../dist/lib/delimiter.mjs";
import { DefaultDomAdapter } from "../dist/lib/domAdapter.mjs";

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
  assert.equal(outcome.alert.reason, "DOM_ERROR");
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
