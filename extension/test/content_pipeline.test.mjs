import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { executeFollowupTurn, executeWorkerJob } from "../dist/lib/contentPipeline.mjs";
import { computeSha256Hex } from "../dist/lib/delimiter.mjs";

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
