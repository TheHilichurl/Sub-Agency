import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { executeWorkerJob } from "../dist/lib/contentPipeline.mjs";
import { computeSha256Hex } from "../dist/lib/delimiter.mjs";

function createMockChatDom() {
  const dom = new JSDOM(
    `<!DOCTYPE html>
    <html>
      <body>
        <main data-blindbox-responses>
          <form data-blindbox-dropzone>
            <input type="file" />
            <textarea data-blindbox-input></textarea>
            <button data-blindbox-submit type="button">Send</button>
          </form>
        </main>
      </body>
    </html>`,
    { url: "https://worker.local/" }
  );
  // jsdom does not ship DataTransfer by default; provide minimal compliant polyfill for unit testing
  if (!dom.window.DataTransfer) {
    dom.window.DataTransfer = class {
      constructor() {
        this._files = [];
        this.items = {
          add: (file) => this._files.push(file),
        };
      }
      get files() {
        return this._files;
      }
    };
  }
  return dom;
}

test("3-signal completion detector waits for streaming end + debounce + valid tags, and attaches context files", async () => {
  const dom = createMockChatDom();
  const doc = dom.window.document;
  const fileInput = doc.querySelector('input[type="file"]');
  const submitBtn = doc.querySelector("button[data-blindbox-submit]");
  const main = doc.querySelector("main");

  let fileChangeFired = false;
  fileInput.addEventListener("change", () => {
    fileChangeFired = fileInput.files.length === 1 && fileInput.files[0].name === "src__sample.ts";
  });

  submitBtn.addEventListener("click", () => {
    // 1. Start streaming with partial response (contains valid tags early, but streaming indicator is active!)
    const stopBtn = doc.createElement("button");
    stopBtn.setAttribute("data-blindbox-streaming", "true");
    main.appendChild(stopBtn);

    const msg = doc.createElement("div");
    msg.setAttribute("data-blindbox-message", "assistant");
    msg.textContent = `<blindbox_out job_id="job_p3_1" nonce="bbx_12345678">
partial
</blindbox_out>
<blindbox_summary nonce="bbx_12345678">
- partial
</blindbox_summary>`;
    main.appendChild(msg);

    // 2. Mutate text while streaming, then stop streaming after 80ms
    setTimeout(() => {
      msg.textContent = `<blindbox_out job_id="job_p3_1" nonce="bbx_12345678">
final analysis output
</blindbox_out>
<blindbox_summary nonce="bbx_12345678">
- Analyzed src/sample.ts
</blindbox_summary>`;
      stopBtn.remove();
    }, 80);
  });

  const start = Date.now();
  const res = await executeWorkerJob(
    {
      type: "DISPATCH_JOB",
      slot_id: "slot_worker_01",
      job_id: "job_p3_1",
      instruction_path: ".blindbox/jobs/job_p3_1/instruction.md",
      instruction_text: "Analyze src/sample.ts",
      context_files: ["src/sample.ts"],
      context_payloads: [
        {
          path: "src/sample.ts",
          content_base64: Buffer.from("export const x = 1;\n").toString("base64"),
        },
      ],
      drive_refs: [],
      delimiter_nonce: "bbx_12345678",
      target_url: "https://worker.local/",
    },
    {
      win: dom.window,
      debounceMs: 120,
      pollIntervalMs: 20,
      timeoutMs: 3000,
    }
  );

  const elapsed = Date.now() - start;
  assert.equal(fileChangeFired, true);
  assert.equal(res.ok, true);
  assert.equal(res.artifact, "final analysis output");
  assert.equal(res.summary, "- Analyzed src/sample.ts");
  assert.equal(res.checksum_sha256, await computeSha256Hex("final analysis output"));
  assert.ok(elapsed >= 180, `Expected debounce after streaming end, elapsed=${elapsed}ms`);
});

test("NEEDS_HUMAN challenge triggers immediate alert without any bypass attempt", async () => {
  const dom = createMockChatDom();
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
      target_url: "https://worker.local/",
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
