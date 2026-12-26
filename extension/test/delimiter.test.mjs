import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWorkerPrompt,
  parseWorkerResponse,
  computeSha256Hex,
  sanitizeLiveStreamPreview,
} from "../dist/lib/delimiter.mjs";

test("buildWorkerPrompt embeds contract, job_id, nonce, and instruction body", () => {
  const prompt = buildWorkerPrompt("job_123", "bbx_deadbeef", "Analyze src/app.ts");
  assert.ok(prompt.includes("You are OrbitAgents"));
  assert.ok(prompt.includes('<blindbox_out job_id="job_123" nonce="bbx_deadbeef">'));
  assert.ok(prompt.includes('<blindbox_summary nonce="bbx_deadbeef">'));
  assert.ok(prompt.includes('<blindbox_error job_id="job_123" nonce="bbx_deadbeef" code="MISSING_CONTEXT">'));
  assert.ok(prompt.endsWith("Task:\nAnalyze src/app.ts"));
});

test("parseWorkerResponse extracts valid output + summary and rejects mismatched nonce/job_id", () => {
  const raw = `Preamble ignored
<blindbox_out job_id="job_123" nonce="bbx_11223344">
export const ok = true;
</blindbox_out>
<blindbox_summary nonce="bbx_11223344">
- Added ok flag
</blindbox_summary>`;

  const parsed = parseWorkerResponse(raw, "job_123", "bbx_11223344");
  assert.equal(parsed.kind, "success");
  assert.equal(parsed.artifact, "export const ok = true;");
  assert.equal(parsed.summary, "- Added ok flag");

  const wrongNonce = parseWorkerResponse(raw, "job_123", "bbx_99999999");
  assert.equal(wrongNonce.kind, "incomplete");

  const wrongJob = parseWorkerResponse(raw, "job_other", "bbx_11223344");
  assert.equal(wrongJob.kind, "incomplete");
});

test("parseWorkerResponse supports reversed attributes, embedded closing tag, and HTML-escaped tags", () => {
  const reversed = `<blindbox_out nonce="bbx_abcd" job_id="job_rev">
const example = "</blindbox_out>";
</blindbox_out>
<blindbox_summary nonce="bbx_abcd">
- Reversed attrs ok
</blindbox_summary>`;
  const p1 = parseWorkerResponse(reversed, "job_rev", "bbx_abcd");
  assert.equal(p1.kind, "success");
  assert.equal(p1.artifact, 'const example = "</blindbox_out>";');

  const escaped = `&lt;blindbox_out job_id=&quot;job_esc&quot; nonce=&quot;bbx_ef01&quot;&gt;
hello
&lt;/blindbox_out&gt;
&lt;blindbox_summary nonce=&quot;bbx_ef01&quot;&gt;
- Escaped ok
&lt;/blindbox_summary&gt;`;
  const p2 = parseWorkerResponse(escaped, "job_esc", "bbx_ef01");
  assert.equal(p2.kind, "success");
  assert.equal(p2.artifact, "hello");
});

test("parseWorkerResponse handles blindbox_error MISSING_CONTEXT", () => {
  const raw = `<blindbox_error code="MISSING_CONTEXT" nonce="bbx_aabbccdd" job_id="job_456">
Missing src/types.ts
</blindbox_error>`;

  const parsed = parseWorkerResponse(raw, "job_456", "bbx_aabbccdd");
  assert.equal(parsed.kind, "error");
  assert.equal(parsed.code, "MISSING_CONTEXT");
  assert.equal(parsed.detail, "Missing src/types.ts");
});

test("computeSha256Hex matches standard SHA-256 vector", async () => {
  const hash = await computeSha256Hex("hello world");
  assert.equal(
    hash,
    "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"
  );
});

test("parseWorkerResponse unwraps outer code fence and DOM extractor preserves /** & backticks", async () => {
  const { JSDOM } = await import("jsdom");
  const { extractResponsePreservingCode } = await import("../dist/lib/domAdapter.mjs");

  const dom = new JSDOM(`<!DOCTYPE html>
    <html><body>
      <model-response><message-content>
        <p>&lt;blindbox_out job_id="job_code" nonce="bbx_cc11"&gt;</p>
        <pre><code class="language-js">/** JSDoc preserved */\nconst fn = (x) =&gt; \`val:\${x}\`;</code></pre>
        <p>&lt;/blindbox_out&gt;</p>
        <p>&lt;blindbox_summary nonce="bbx_cc11"&gt;</p>
        <p>- Code preserved</p>
        <p>&lt;/blindbox_summary&gt;</p>
      </message-content></model-response>
    </body></html>`);

  const msgEl = dom.window.document.querySelector("model-response message-content");
  const extracted = extractResponsePreservingCode(msgEl);
  const parsed = parseWorkerResponse(extracted, "job_code", "bbx_cc11");
  assert.equal(parsed.kind, "success");
  assert.ok(parsed.artifact.includes("/** JSDoc preserved */"));
  assert.ok(parsed.artifact.includes("`val:${x}`"));

  const fencedRaw = `<blindbox_out job_id="job_html" nonce="bbx_hh22">
\`\`\`html
<!DOCTYPE html>
<html><body><h1>OK</h1></body></html>
\`\`\`
</blindbox_out>
<blindbox_summary nonce="bbx_hh22">
- Wrapped HTML unwrapped cleanly
</blindbox_summary>`;
  const parsedHtml = parseWorkerResponse(fencedRaw, "job_html", "bbx_hh22");
  assert.equal(parsedHtml.kind, "success");
  assert.equal(parsedHtml.artifact, "<!DOCTYPE html>\n<html><body><h1>OK</h1></body></html>");
});

test("buildWorkerPrompt supports autonomous CRUD mode and parses blindbox_ops / blindbox_request", () => {
  const prompt = buildWorkerPrompt("job_crud", "bbx_crud1", "Build auth helper", {
    crudEnabled: true,
    writeFiles: ["src/auth/**"],
  });
  assert.ok(prompt.includes("You are OrbitAgents"));
  assert.ok(prompt.includes("src/auth/**"));
  assert.ok(prompt.includes('<blindbox_ops job_id="job_crud" nonce="bbx_crud1">'));
  assert.ok(prompt.includes('<blindbox_request job_id="job_crud" nonce="bbx_crud1">'));

  const reqRaw = `<blindbox_request job_id="job_crud" nonce="bbx_crud1">
<read_file path="src/config.ts" />
<list_dir path="src" />
</blindbox_request>`;
  const reqParsed = parseWorkerResponse(reqRaw, "job_crud", "bbx_crud1");
  assert.equal(reqParsed.kind, "request");
  assert.ok(reqParsed.requestXml.includes('path="src/config.ts"'));

  const opsRaw = `<blindbox_ops job_id="job_crud" nonce="bbx_crud1">
<file_write path="src/auth/token.ts" op="create">
export const token = "ok";
</file_write>
</blindbox_ops>
<blindbox_summary nonce="bbx_crud1">
- Created src/auth/token.ts
</blindbox_summary>`;
  const opsParsed = parseWorkerResponse(opsRaw, "job_crud", "bbx_crud1");
  assert.equal(opsParsed.kind, "ops");
  assert.ok(opsParsed.opsXml.includes('path="src/auth/token.ts"'));
  assert.equal(opsParsed.summary, "- Created src/auth/token.ts");
});

test("DefaultDomAdapter extracts Gemini 4 React/StyleX responses without model-response tag and ignores user prompt & Dictate button", async () => {
  const { JSDOM } = await import("jsdom");
  const { DefaultDomAdapter } = await import("../dist/lib/domAdapter.mjs");

  const dom = new JSDOM(`<!DOCTYPE html>
    <html><body>
      <main>
        <div class="x1n2onr6 user-bubble">
          [ORBITAGENTS — AUTONOMOUS WORKER]
          &lt;blindbox_ops job_id="job_g4" nonce="bbx_g4"&gt;example&lt;/blindbox_ops&gt;
        </div>
        <div class="x1n2onr6 assistant-turn-1">
          <p>&lt;blindbox_out job_id="job_old" nonce="bbx_old"&gt;old&lt;/blindbox_out&gt;</p>
          <p>&lt;blindbox_summary nonce="bbx_old"&gt;- old&lt;/blindbox_summary&gt;</p>
        </div>
        <div class="x1n2onr6 assistant-turn-2">
          <p>&lt;blindbox_ops job_id="job_g4" nonce="bbx_g4"&gt;</p>
          <pre><code class="language-xml">&lt;file_write path="src/calc.js" op="create"&gt;console.log("OK:42");&lt;/file_write&gt;</code></pre>
          <p>&lt;/blindbox_ops&gt;</p>
          <p>&lt;blindbox_summary nonce="bbx_g4"&gt;- Created calc.js&lt;/blindbox_summary&gt;</p>
        </div>
        <div class="input-area-container">
          <div class="ql-editor" contenteditable="true" role="textbox"></div>
          <button aria-label="Dictate" class="x1n2onr6"></button>
        </div>
      </main>
    </body></html>`);

  const adapter = new DefaultDomAdapter(dom.window.document);
  const extracted = adapter.getLatestResponseText("bbx_g4");
  const parsed = parseWorkerResponse(extracted, "job_g4", "bbx_g4");
  assert.equal(parsed.kind, "ops");
  assert.ok(parsed.opsXml.includes('path="src/calc.js"'));
  assert.equal(parsed.summary, "- Created calc.js");
  assert.equal(adapter.getSubmitButton(), null, "Must never mistake Dictate mic button for Submit");

  // Multi-turn nonce isolation: requesting a NEW turn's nonce must NOT return the older turn's completed tags!
  assert.equal(
    adapter.getLatestResponseText("bbx_turn3_new"),
    "",
    "Must not shadow Turn 3 with older completed Turn 2 tags"
  );

  // Regression guard: DefaultDomAdapter MUST ignore our own Orchestrator/Worker/Read-Only user prompt bubble!
  const orchPrompt = buildWorkerPrompt("job_self", "bbx_self99", "Inspect workspace", {
    isOrchestrator: true,
    writeFiles: ["*"],
    availableSubWorkers: 4,
  });
  const domSelf = new JSDOM(`<!DOCTYPE html><html><body><main><div class="x1n2onr6 user-query-bubble"></div></main></body></html>`);
  domSelf.window.document.querySelector(".user-query-bubble").textContent = orchPrompt;
  const adapterSelf = new DefaultDomAdapter(domSelf.window.document);
  assert.equal(
    adapterSelf.getLatestResponseText("bbx_self99"),
    "",
    "Must NEVER extract our own injected Orchestrator prompt bubble as Gemini's response"
  );
});

test("DefaultDomAdapter auto-accepts Hand off tasks & Connected Apps consent modals while skipping No thanks", async () => {
  const { JSDOM } = await import("jsdom");
  const { DefaultDomAdapter } = await import("../dist/lib/domAdapter.mjs");

  const dom = new JSDOM(`<!DOCTYPE html>
    <html><body>
      <div class="cdk-overlay-container">
        <div role="dialog" aria-modal="true">
          <h2>Hand off tasks to Gemini</h2>
          <p>Gemini uses info from your Connected Apps, Personal Intelligence. Works on your behalf. Supervise sensitive tasks.</p>
          <button id="noBtn">No thanks</button>
          <button id="contBtn">Continue</button>
        </div>
      </div>
    </body></html>`);

  let clicked = "";
  dom.window.document.getElementById("noBtn").addEventListener("click", () => { clicked = "no"; });
  dom.window.document.getElementById("contBtn").addEventListener("click", () => { clicked = "continue"; });

  const adapter = new DefaultDomAdapter(dom.window.document);
  assert.equal(adapter.tryDismissOnboardingOrConsentDialog(), true);
  assert.equal(clicked, "continue");
});

test("extractResponsePreservingCode cleanly converts Gemini 4 React/StyleX Markdown without list/bold/code/KaTeX/blockquote corruption", async () => {
  const { JSDOM } = await import("jsdom");
  const { extractResponsePreservingCode } = await import("../dist/lib/domAdapter.mjs");

  const dom = new JSDOM(`<!DOCTYPE html>
    <html><body>
      <div class="assistant-turn">
        <h1>Roblox Blox Fruits Automation</h1>
        <p>Viết bằng <strong>Luau</strong> cho <strong>Roblox</strong><strong> —</strong><strong> Blox</strong><strong> Fruits</strong> và <strong>Low-GC</strong><strong> (Low</strong><strong> Garbage</strong><strong> Collection)</strong>.</p>
        <ol>
          <li><div>1.</div><div><p>Tổng quan kiến trúc dự án</p></div></li>
          <li>
            <div>2.</div>
            <div>
              <p>Hệ thống giám sát Janus</p>
              <ul>
                <li><div><p>Kiến trúc 7 phân hệ</p></div></li>
                <li><div><p><strong>Vòng lặp giám sát chính </strong><code>1s</code><strong> (</strong><code>runMonitorTick</code><strong>)</strong>: ổn định</p></div></li>
                <li><div><p><strong>Cơ chế dọn dẹp khi chạy lại (</strong><code>_G.__ModSkinCleanup</code><strong>)</strong>: an toàn</p></div></li>
                <li><div><p><strong>Xử lý sự kiện đơn nút </strong><strong><span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">O(1)</annotation></semantics></math></span><span class="katex-html">O(1)</span></span></strong> vs <span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">O(N^2)</annotation></semantics></math></span><span class="katex-html">O(N2)</span></span></p></div></li>
              </ul>
            </div>
          </li>
        </ol>
        <blockquote>
          <p><strong>External Clock Sync:</strong> gửi GET tới <code>[https://www.google.com/generate_204](https://www.google.com/generate_204)</code>.</p>
        </blockquote>
        <div class="code-wrap">
          <div class="code-hdr"><span>Code snippet</span><button>Copy code</button></div>
          <pre><code>Auto-Aim/\n└── JanusMonitorBot.lua</code></pre>
        </div>
        <div class="code-wrap">
          <div class="code-hdr"><span>Plaintext</span><button>Copy code</button></div>
          <pre><code>layer-1 -&gt; layer-2</code></pre>
        </div>
      </div>
    </body></html>`);

  const turn = dom.window.document.querySelector(".assistant-turn");
  const md = extractResponsePreservingCode(turn);

  // 1. No fragmented bold markers
  assert.ok(md.includes("**Roblox — Blox Fruits**"), `Expected merged bold, got:\n${md}`);
  assert.ok(md.includes("**Low-GC (Low Garbage Collection)**"), `Expected merged Low-GC bold, got:\n${md}`);
  assert.ok(!md.includes("****"), `Must not contain ****:\n${md}`);

  // 2. Bold wrapping inline code cleanly
  assert.ok(md.includes("**Vòng lặp giám sát chính `1s` (`runMonitorTick`)**:"), `Expected clean bold+code, got:\n${md}`);
  assert.ok(md.includes("**Cơ chế dọn dẹp khi chạy lại (`_G.__ModSkinCleanup`)**:"), `Expected clean bold+paren code, got:\n${md}`);

  // 3. No duplicated ordered list numbering or blank lines after markers
  assert.ok(md.includes("1. Tổng quan kiến trúc dự án"), `Expected single-line ordered item, got:\n${md}`);
  assert.ok(!md.includes("1.\n1."), `Must not duplicate 1.:\n${md}`);
  assert.ok(md.includes("  - Kiến trúc 7 phân hệ"), `Expected indented nested bullet, got:\n${md}`);
  assert.ok(!md.includes("- \n\n"), `Must not break line after bullet:\n${md}`);

  // 4. Single-copy KaTeX LaTeX (no O(1)O(1) or O(N2)O(N^2))
  assert.ok(md.includes("$O(1)$"), `Expected single $O(1)$, got:\n${md}`);
  assert.ok(md.includes("$O(N^2)$"), `Expected single $O(N^2)$, got:\n${md}`);
  assert.ok(!md.includes("O(1)O(1)"), `Must not duplicate KaTeX:\n${md}`);
  assert.ok(!md.includes("O(N2)"), `Must not leak visual mathml duplicate:\n${md}`);

  // 5. Blockquote on same line + unwrapped duplicate URL inside inline code
  assert.ok(md.includes("> **External Clock Sync:**"), `Expected clean blockquote, got:\n${md}`);
  assert.ok(!md.includes("> \n\n"), `Must not break line after >:\n${md}`);
  assert.ok(md.includes("`https://www.google.com/generate_204`"), `Expected clean URL in backticks, got:\n${md}`);
  assert.ok(!md.includes("[https://www.google.com/generate_204]("), `Must unwrap dup link in backticks:\n${md}`);

  // 6. No leaked "Code snippet" or "Plaintext" text above fences; language promoted to ```plaintext
  assert.ok(!md.includes("Code snippet"), `Must strip Code snippet label:\n${md}`);
  assert.ok(md.includes("```plaintext\nlayer-1 -> layer-2\n```"), "Expected plaintext code fence, got:\n" + md);
});

test("DefaultDomAdapter auto-agrees 'Creating content from images and files' React overlay modal without role=dialog", async () => {
  const { JSDOM } = await import("jsdom");
  const { DefaultDomAdapter } = await import("../dist/lib/domAdapter.mjs");

  const dom = new JSDOM(`<!DOCTYPE html>
    <html><body>
      <div class="x-overlay-backdrop">
        <div class="x-card">
          <h3>Creating content from images and files</h3>
          <div class="actions">
            <button id="cancelBtn">Cancel</button>
            <button id="agreeBtn">Agree</button>
          </div>
        </div>
      </div>
    </body></html>`);

  let clicked = "";
  dom.window.document.getElementById("cancelBtn").addEventListener("click", () => { clicked = "cancel"; });
  dom.window.document.getElementById("agreeBtn").addEventListener("click", () => { clicked = "agree"; });

  const adapter = new DefaultDomAdapter(dom.window.document);
  assert.equal(adapter.tryDismissOnboardingOrConsentDialog(), true);
  assert.equal(clicked, "agree");
});

test("parseWorkerResponse relaxed rescue recovers bare <file_write> and drifted job_id, while empty HTML table emits no stray pipes", async () => {
  const { JSDOM } = await import("jsdom");
  const { extractResponsePreservingCode } = await import("../dist/lib/domAdapter.mjs");

  const bareWrite = `<file_write path="README.md" op="create"># Title\nClean body</file_write>`;
  assert.equal(parseWorkerResponse(bareWrite, "job_x", "bbx_1", false).kind, "incomplete");
  const rescued = parseWorkerResponse(bareWrite, "job_x", "bbx_1", true);
  assert.equal(rescued.kind, "ops");
  assert.ok(rescued.opsXml.includes('path="README.md"'));

  const driftedOut = `<blindbox_out job_id="job_typo" nonce="bbx_old">Hello world</blindbox_out><blindbox_summary nonce="bbx_old">- Done</blindbox_summary>`;
  assert.equal(parseWorkerResponse(driftedOut, "job_real", "bbx_new", false).kind, "incomplete");
  const rescuedOut = parseWorkerResponse(driftedOut, "job_real", "bbx_new", true);
  assert.equal(rescuedOut.kind, "success");
  assert.equal(rescuedOut.artifact, "Hello world");

  // Unformatted text without any XML tags must still remain incomplete (FORMAT_ERROR)
  assert.equal(parseWorkerResponse("Here is an unformatted answer without XML tags.", "job_x", "bbx_1", true).kind, "incomplete");

  // Empty decorative HTML table must not emit "|  |"
  const dom = new JSDOM(`<!DOCTYPE html><html><body><div><table><tr><td> </td></tr></table><p>- Clean bullet</p></div></body></html>`);
  const md = extractResponsePreservingCode(dom.window.document.querySelector("div"));
  assert.ok(!md.includes("|  |"), `Must not emit empty pipe row, got:\n${md}`);
  assert.equal(md, "- Clean bullet");
});

test("parseWorkerResponse relaxed rescue recovers bare tool calls (<read_file>, <mcp_call>) when <blindbox_request> is omitted", () => {
  const bareTools = `Let me inspect the file and MCP server:\n<read_file path="src/app.ts" symbol="main" />\n<mcp_call server="github" tool="list_issues">{"state":"open"}</mcp_call>`;
  assert.equal(parseWorkerResponse(bareTools, "job_t", "bbx_t", false).kind, "incomplete");
  const rescued = parseWorkerResponse(bareTools, "job_t", "bbx_t", true);
  assert.equal(rescued.kind, "request");
  assert.ok(rescued.requestXml.includes('symbol="main"'));
  assert.ok(rescued.requestXml.includes('server="github"'));
});

test("parseWorkerResponse merges combined <blindbox_ops> + <blindbox_request> in a single turn", () => {
  const combined = `<blindbox_ops job_id="job_combo" nonce="bbx_c1">
<file_delete path="STRUCTURE.md" />
</blindbox_ops>
<blindbox_request job_id="job_combo" nonce="bbx_c1">
<read_file path="src/main.ts" start_line="1" end_line="120" />
<spawn_worker name="w1" read_files="a.ts" write_files="">Analyze a.ts</spawn_worker>
</blindbox_request>`;
  const parsed = parseWorkerResponse(combined, "job_combo", "bbx_c1", false);
  assert.equal(parsed.kind, "request");
  assert.ok(parsed.requestXml.includes('<file_delete path="STRUCTURE.md" />'));
  assert.ok(parsed.requestXml.includes('<read_file path="src/main.ts"'));
  assert.ok(parsed.requestXml.includes('<spawn_worker name="w1"'));
});

test("netTap parses Gemini StreamGenerate wrb.fr frames, isolates candidate[0], and tracks thinkingChars", async () => {
  const { createWrbParseState, feedWrbStreamChunk, flushWrbStream } = await import("../dist/lib/netTap.mjs");
  const st = createWrbParseState();

  const innerFrame1 = JSON.stringify([
    null,
    ["c_1", "r_1"],
    null,
    null,
    [
      [
        "rc_primary",
        ['<blindbox_out job_id="job_net" nonce="bbx_net1">Partial'],
        null, null, null, null, null, null, null, null,
        null, null, null, null, null, null, null, null,
        null, null, null, null, null, null, null, null,
        null, null, null, null, null, null, null, null,
        null, null, null,
        ["Thinking step 1 analyzing workspace files"],
      ],
      ["rc_draft2", ["Competing Draft B must be ignored"]],
    ],
  ]);

  const innerFrame2 = JSON.stringify([
    null,
    ["c_1", "r_1"],
    null,
    null,
    [
      [
        "rc_primary",
        ['<blindbox_out job_id="job_net" nonce="bbx_net1">Final raw Markdown</blindbox_out><blindbox_summary nonce="bbx_net1">- Done</blindbox_summary>'],
      ],
      ["rc_draft2", ["Competing Draft B must be ignored"]],
    ],
  ]);

  const stream =
    ")]}'\n\n" +
    "120\n" +
    JSON.stringify([["wrb.fr", null, innerFrame1, null, null, null, "generic"]]) + "\n" +
    "240\n" +
    JSON.stringify([["wrb.fr", null, innerFrame2, null, null, null, "generic"]]) + "\n";

  // Feed in arbitrary split chunks to simulate network streaming
  feedWrbStreamChunk(st, stream.slice(0, 60));
  feedWrbStreamChunk(st, stream.slice(60));
  flushWrbStream(st);

  assert.ok(st.thinkingChars >= 30, `Expected thinkingChars >= 30, got ${st.thinkingChars}`);
  assert.ok(st.bestText.includes("Final raw Markdown"));
  assert.ok(!st.bestText.includes("Competing Draft B"));
});

test("waitForCompletion resolves instantly via Zero-Render NetTap even when DOM stays empty/frozen", async () => {
  const { JSDOM } = await import("jsdom");
  const { executeWorkerJob } = await import("../dist/lib/contentPipeline.mjs");
  const dom = new JSDOM(`<!DOCTYPE html>
    <html><body>
      <main>
        <div class="ql-editor" contenteditable="true" role="textbox"></div>
        <button aria-label="Send message" class="send-button"></button>
      </main>
    </body></html>`);

  const win = dom.window;
  // Simulate Zero-Render NetTap posting the completed StreamGenerate payload 60ms after submit
  // while DOM stays completely empty (e.g. frozen renderer!)
  setTimeout(() => {
    win.postMessage(
      {
        __orbitNetTap: true,
        kind: "done",
        reqId: 1,
        startedAt: Date.now(),
        text: '<blindbox_out job_id="job_zr" nonce="bbx_zr99">Zero-render instant answer!</blindbox_out><blindbox_summary nonce="bbx_zr99">- Instant</blindbox_summary>',
        thinkingChars: 120,
        bytes: 512,
      },
      "*"
    );
  }, 60);

  const t0 = Date.now();
  const res = await executeWorkerJob(
    {
      type: "DISPATCH_JOB",
      slot_id: "slot_1",
      job_id: "job_zr",
      instruction_path: "instruction.md",
      instruction_text: "Test zero render",
      context_files: [],
      context_payloads: [],
      drive_refs: [],
      delimiter_nonce: "bbx_zr99",
      target_url: "https://gemini.google.com/app",
    },
    { win, debounceMs: 50, timeoutMs: 3000 }
  );
  const elapsed = Date.now() - t0;
  assert.equal(res.ok, true);
  assert.equal(res.artifact, "Zero-render instant answer!");
  assert.ok(elapsed < 1500, `Expected fast zero-render resolution, took ${elapsed}ms`);
});

test("sanitizeLiveStreamPreview strips unclosed blindbox_request/ops/tool tags even after Vietnamese preamble", () => {
  const leaked = `Kế hoạch thực hiện ngắn:
1. Phân tích song song modskin.lua
2. Tổng hợp báo cáo

<blindbox_request job_id="job_01MA0888" nonce="bbx_41782111">
<update_plan steps="Step 1:in_progress" />
<file_info path="modskin.lua" />`;
  const clean = sanitizeLiveStreamPreview(leaked);
  assert.ok(!clean.includes("<blindbox_request"), `Leaked blindbox_request: ${clean}`);
  assert.ok(!clean.includes("<update_plan"), `Leaked update_plan: ${clean}`);
  assert.ok(!clean.includes("<file_info"), `Leaked file_info: ${clean}`);
  assert.ok(clean.includes("Kế hoạch thực hiện ngắn:"));

  // Pure tool call with partial tag streaming
  assert.equal(sanitizeLiveStreamPreview('<blindbox_request job_id="j1"'), "");
  assert.equal(sanitizeLiveStreamPreview("Hello world <blindbox_"), "Hello world");
  assert.equal(sanitizeLiveStreamPreview("Done.<file_patch"), "Done.");

  // Clean unwrap of <blindbox_out> while streaming
  assert.equal(
    sanitizeLiveStreamPreview(
      '<blindbox_out job_id="j1" nonce="bbx_1">## Final Report\n- OK</blindbox_out><blindbox_summary nonce="bbx_1">- s'
    ),
    "## Final Report\n- OK"
  );
});

test("NetTap v3 extracts thinkingText and double-encoded batchexecute JSON candidates", async () => {
  const { createWrbParseState, feedWrbStreamChunk, flushWrbStream } = await import("../dist/lib/netTap.mjs");
  const st = createWrbParseState();
  const deepInner = JSON.stringify([
    null,
    null,
    null,
    null,
    [
      [
        "rc_deep01",
        ["Decoded double-encoded Gemini 4 output"],
        ...new Array(35).fill(null),
        [["Inspecting modskin.lua outline first", "Then checking memory leaks"]],
      ],
    ],
  ]);
  // Outer Gemini 4 RPC array where inner payload is double-encoded inside an array
  const line = JSON.stringify([["rpc", "x", [deepInner]]]) + "\n";
  feedWrbStreamChunk(st, line);
  flushWrbStream(st);
  assert.equal(st.bestText, "Decoded double-encoded Gemini 4 output");
  assert.ok(st.thinkingText.includes("Inspecting modskin.lua outline first"));
  assert.ok(st.thinkingChars >= st.thinkingText.length);
});

test("DefaultDomAdapter ignores v0.9.0 lean user prompt & slim Turn-2+ bubbles containing example XML tags", async () => {
  const { JSDOM } = await import("jsdom");
  const { DefaultDomAdapter } = await import("../dist/lib/domAdapter.mjs");

  const userPrompt = buildWorkerPrompt("job_v090", "bbx_v090", "Check daemon/Cargo.toml");
  const dom = new JSDOM(`<!DOCTYPE html>
    <html><body>
      <main>
        <div class="x1n2onr6">${userPrompt.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</div>
        <div class="x1n2onr6">[REQUESTED CONTEXT]\n[T1/12 job_id="job_v090" nonce="bbx_next"] Emit &lt;blindbox_out&gt;.</div>
      </main>
    </body></html>`);

  const adapter = new DefaultDomAdapter(dom.window.document);
  const extracted = adapter.getLatestResponseText("bbx_v090");
  assert.equal(extracted, "", `Expected empty response before model replies, got: ${extracted.slice(0, 120)}`);
});

test("parseWorkerResponse relaxed rescue preserves '>' and '=>' inside quoted tool attributes", () => {
  const raw = `Sure, running now:\n<bg_start id="hm_arrow" cmd="node -e &quot;setTimeout(() => process.exit(0), 500)&quot;" />\n<bg_output id="hm_arrow" />`;
  const parsed = parseWorkerResponse(raw, "job_q1", "bbx_q1", true);
  assert.equal(parsed.kind, "request");
  assert.ok(parsed.requestXml.includes("setTimeout(() => process.exit(0), 500)"), `Truncated arrow in requestXml: ${parsed.requestXml}`);
  assert.ok(parsed.requestXml.includes("<bg_output"), `Expected bg_output alias preserved: ${parsed.requestXml}`);
});

test("v2.1.0 buildWorkerPrompt & sanitizeLiveStreamPreview handle test/lint, lsp/ide, debug DAP, and new streaming tags", async () => {
  const { readFileSync } = await import("node:fs");
  const { sanitizeLiveStreamPreview } = await import("../dist/lib/delimiter.mjs");
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.version, "4.1.0");
  const protocolSrc = readFileSync(new URL("../src/shared/protocol.ts", import.meta.url), "utf8");
  assert.ok(
    protocolSrc.includes(`EXTENSION_VERSION = "${manifest.version}"`),
    `protocol.ts EXTENSION_VERSION must stay in sync with manifest.json (${manifest.version})`
  );

  const prompt = buildWorkerPrompt("job_v2", "bbx_v2", "Hãy chạy test cargo, đặt breakpoint debugpy và tìm hàm parse_ops đang mở trong editor", {
    isOrchestrator: true,
    writeFiles: ["daemon/*"],
    availableSubWorkers: 2,
  });
  assert.ok(prompt.includes("CLEAN DIRECT REPLIES"), "Expected clean direct reply rule");
  assert.ok(prompt.includes('group="test|git|lsp|debug'), "Expected debug & test groups in tool_help");
  assert.ok(prompt.includes("<run_tests"), "Expected contextual <run_tests> tool");
  assert.ok(prompt.includes("<open_editors />"), "Expected contextual <open_editors /> tool");
  assert.ok(prompt.includes("<debug_start"), "Expected contextual <debug_start> DAP tool");

  assert.equal(sanitizeLiveStreamPreview('Để mình kiểm tra <run_tests filter="smoke"'), "Để mình kiểm tra");
  assert.equal(sanitizeLiveStreamPreview('Inspecting <ui_tree window="Code"'), "Inspecting");
  assert.equal(sanitizeLiveStreamPreview('Attaching <debug_start adapter="python"'), "Attaching");
  assert.equal(sanitizeLiveStreamPreview('<patch_preview path="a.rs"><search>x'), "");

  // v2.3.0 Hybrid Image + OCR (<read_screen> / <screenshot mode="ocr|both">) prompt & stream guard
  const ocrPrompt = buildWorkerPrompt("job_ocr", "bbx_ocr", "Hãy đọc chữ trên màn hình và tìm nút Đăng nhập", {
    isOrchestrator: true,
    writeFiles: [],
    availableSubWorkers: 1,
  });
  assert.ok(ocrPrompt.includes("<read_screen"), "Expected <read_screen> tool when user asks to read screen");
  assert.ok(ocrPrompt.includes('mode="ocr|both|image"'), "Expected Hybrid mode attribute");
  assert.equal(sanitizeLiveStreamPreview('Đang đọc chữ <read_screen mode="ocr"'), "Đang đọc chữ");

  // v3.6.0 PC/Process/Window/Skill/Conversation triggers & stream guard
  const pcPrompt = buildWorkerPrompt("job_pc", "bbx_pc", "Tắt ứng dụng notepad và kiểm tra cổng port đang chạy", {
    isOrchestrator: true,
    writeFiles: ["*"],
    availableSubWorkers: 2,
  });
  assert.ok(pcPrompt.includes("<process_kill"), "Expected <process_kill> on Vietnamese PC/process prompt");
  assert.ok(pcPrompt.includes("<port_list"), "Expected <port_list> on port prompt");
  assert.ok(pcPrompt.includes("<window_control"), "Expected <window_control> on PC prompt");
  assert.ok(pcPrompt.includes("LEAD ORCHESTRATOR DELEGATION"), "Expected Orchestrator delegation rule");
  assert.equal(sanitizeLiveStreamPreview('Đang đóng app <process_kill name="notepad"'), "Đang đóng app");
  assert.equal(sanitizeLiveStreamPreview('Đang tạo skill <create_skill name="foo"'), "Đang tạo skill");

  // System-prompt hygiene: AGENTS.md / [AVAILABLE SKILLS] / [WORKSPACE] containing "process/kill/debug/mcp"
  // must NEVER leak <process_kill>, <gui_action>, or <debug_start> into a plain git/code [REQUEST]!
  const scopedPrompt = buildWorkerPrompt(
    "job_scoped",
    "bbx_scp1",
    "[PROJECT RULES]\nAGENTS.md mentions powershell, process, kill, debug, mcp, server, app.\n\n[WORKSPACE]\nREADME.md\n\n[REQUEST]\nKiểm tra git log -n 3",
    { isOrchestrator: true, writeFiles: ["*"], availableSubWorkers: 2 }
  );
  assert.ok(scopedPrompt.includes("<git_log"), "Actual [REQUEST] mentions git -> should include git tools");
  assert.ok(!scopedPrompt.includes("<process_kill"), "AGENTS.md/skills must NOT falsely inject <process_kill>");
  assert.ok(!scopedPrompt.includes("<gui_action"), "AGENTS.md/skills must NOT falsely inject <gui_action>");
  assert.ok(!scopedPrompt.includes("<debug_start"), "AGENTS.md/skills must NOT falsely inject <debug_start>");

  // v4.0.0 System Prompt framing: text-only XML emitter clarity & no <process_kill> on background-server cleanup
  const bgServerPrompt = buildWorkerPrompt(
    "job_bg",
    "bbx_bg1",
    "[REQUEST]\nChạy thử server rồi tắt tiến trình nền sau khi smoke test xong",
    { crudEnabled: true, writeFiles: ["*"] }
  );
  assert.ok(bgServerPrompt.includes("You ONLY generate plain text"), "Expected text-only XML execution framing");
  assert.ok(bgServerPrompt.includes("<bg_stop"), "Expected <bg_stop> for background server");
  assert.ok(!bgServerPrompt.includes("<process_kill"), "Background server cleanup must NOT inject <process_kill>");
});

test("parseWorkerResponse relaxed mode rejects stale previous-turn real job_id/nonce and never rescues bare ops from it", () => {
  const prevTurnBubble = `<blindbox_ops job_id="job_01MAB79SCYD7SBNBGM2SFD9ZW0" nonce="bbx_62abbf31">
<file_write path="_e2e_tmp/calc_stats.js" op="create">
module.exports = { mean: () => 0 };
</file_write>
</blindbox_ops>
<blindbox_summary nonce="bbx_62abbf31">
- Created _e2e_tmp/calc_stats.js
</blindbox_summary>`;
  const res = parseWorkerResponse(
    prevTurnBubble,
    "job_01MAB7A97ANB6VYV85TRGYJ53V",
    "bbx_eb322132",
    true
  );
  assert.equal(res.kind, "incomplete");
});

test("v3.6.3 hasBinaryMediaPayloads ignores stray .bin snapshots so Zero-DOM stays enabled", async () => {
  const { hasBinaryMediaPayloads } = await import("../dist/lib/contentPipeline.mjs");
  const rawBinB64 = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x76, 0x38]).toString("base64");
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).toString("base64");
  assert.equal(
    hasBinaryMediaPayloads([
      { path: "5333c1dd67/v8_context_snapshot.bin", content_base64: rawBinB64 },
      { path: "5333c1dd67/snapshot_blob.bin", content_base64: rawBinB64 },
    ]),
    false
  );
  assert.equal(
    hasBinaryMediaPayloads([{ path: "screenshots/ui.png", content_base64: pngB64 }]),
    true
  );
});

test("v3.6.4 getSubmitButton ignores Vietnamese sidebar 'Lựa chọn khác' button", async () => {
  const { JSDOM } = await import("jsdom");
  const { DefaultDomAdapter } = await import("../dist/lib/domAdapter.mjs");
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <aside class="conversations-container">
      <button aria-label="Lựa chọn khác cho You are OrbitAgents" class="mdc-icon-button">...</button>
    </aside>
    <div class="input-area-container">
      <div class="ql-editor" contenteditable="true"></div>
      <button aria-label="Gửi tin nhắn" class="send-button">Send</button>
    </div>
  </body></html>`);
  const adapter = new DefaultDomAdapter(dom.window.document);
  const btn = adapter.getSubmitButton();
  assert.ok(btn, "Expected composer Send button");
  assert.equal(btn.getAttribute("aria-label"), "Gửi tin nhắn");
});

test("v3.7.0 sanitizeGeminiModelHeader strips leaked cid, generates fresh UUID per call, and syncs live bl", async () => {
  const { sanitizeGeminiModelHeader } = await import("../dist/lib/zeroDomClient.mjs");
  const dirty = JSON.stringify([
    1, null, null, null, "56fdd199312815e2", null, "vi", null, [4, 33],
    null, null, null, null, null, 3, 1, "A5DC02E8-75ED-4DB9-97E2-D2C974CF8C52",
    ["boq_gemini-web-uiserver_20261218.13_p0"]
  ]);
  const r1 = JSON.parse(sanitizeGeminiModelHeader(dirty, "boq_gemini-web-uiserver_20261221.05_p0", false));
  const r2 = JSON.parse(sanitizeGeminiModelHeader(dirty, "boq_gemini-web-uiserver_20261221.05_p0", false));
  assert.equal(r1[4], null, "Leaked conversationId at index 4 must be nulled");
  assert.equal(r1[14], 3, "Model ID at index 14 preserved");
  assert.equal(r1[15], 1, "Effort ID at index 15 preserved");
  assert.notEqual(r1[16], "A5DC02E8-75ED-4DB9-97E2-D2C974CF8C52", "Stale frozen UUID must be replaced");
  assert.notEqual(r1[16], r2[16], "Each request must receive a fresh unique UUID");
  assert.deepEqual(r1[17], ["boq_gemini-web-uiserver_20261221.05_p0"], "Same-service boq bl synced");

  // Different boq service must NOT overwrite boq_gemini-web-uiserver_
  const rDiff = JSON.parse(sanitizeGeminiModelHeader(dirty, "boq_assistant-bard-web-server_20261221.05_p0", false));
  assert.deepEqual(rDiff[17], ["boq_gemini-web-uiserver_20261218.13_p0"], "Cross-service bl must not overwrite");

  // Storage mode replaces UUID with neutral placeholder
  const rStore = JSON.parse(sanitizeGeminiModelHeader(dirty, null, true));
  assert.equal(rStore[4], null);
  assert.equal(rStore[16], "00000000-0000-4000-8000-000000000000");

  // v3.8.0 Model-family + effort integrity guard prevents BOTH family poisoning (Helium <-> Neon)
  // AND effort poisoning (Helium Low [1,1] cached under 4_hydrogen_high which requires [1,2])
  const { isHeaderCompatibleWithModelKey, synthesizeGeminiModelHeader } = await import("../dist/lib/zeroDomClient.mjs");
  const heliumLowHdr = JSON.stringify([1,null,null,null,null,null,"en",null,[4],null,null,null,null,null,1,1,"00000000-0000-4000-8000-000000000000",["boq_gemini-web-uiserver_20261218.13_p0"]]);
  const heliumHighHdr = JSON.stringify([1,null,null,null,null,null,"en",null,[4],null,null,null,null,null,1,2,"00000000-0000-4000-8000-000000000000",["boq_gemini-web-uiserver_20261218.13_p0"]]);
  const neonHighHdr = JSON.stringify([1,null,null,null,null,null,"en",null,[4],null,null,null,null,null,3,2,"00000000-0000-4000-8000-000000000000",["boq_gemini-web-uiserver_20261218.13_p0"]]);
  assert.equal(isHeaderCompatibleWithModelKey("4_neon_high", heliumLowHdr), false);
  assert.equal(isHeaderCompatibleWithModelKey("4_neon_high", neonHighHdr), true);
  assert.equal(isHeaderCompatibleWithModelKey("4_hydrogen_high", neonHighHdr), false);
  assert.equal(isHeaderCompatibleWithModelKey("4_hydrogen_high", heliumLowHdr), false, "Helium Low [1,1] must NOT poison 4_hydrogen_high [1,2]");
  assert.equal(isHeaderCompatibleWithModelKey("4_hydrogen_low", heliumLowHdr), true);
  assert.equal(isHeaderCompatibleWithModelKey("4_hydrogen_high", heliumHighHdr), true);

  // Zero-warmup header synthesizer derives exact [14, 15] for all Gemini 4 models/efforts
  const synthHeliHigh = JSON.parse(synthesizeGeminiModelHeader("4_hydrogen_high", neonHighHdr, "boq_gemini-web-uiserver_20261223.01_p0"));
  assert.equal(synthHeliHigh[14], 1);
  assert.equal(synthHeliHigh[15], 2);
  assert.deepEqual(synthHeliHigh[17], ["boq_gemini-web-uiserver_20261223.01_p0"]);
  const synthAuto = JSON.parse(synthesizeGeminiModelHeader("auto", neonHighHdr, null));
  assert.equal(synthAuto[14], 6);
  assert.equal(synthAuto[15], null);
  const synthNeonMed = JSON.parse(synthesizeGeminiModelHeader("4_neon_medium", heliumLowHdr, null));
  assert.equal(synthNeonMed[14], 3);
  assert.equal(synthNeonMed[15], 4);
});

test("v3.7.3 extractResponsePreservingCode preserves Python dunders & indented methods inside unfenced <file_write>", async () => {
  const { JSDOM } = await import("jsdom");
  const { extractResponsePreservingCode } = await import("../dist/lib/domAdapter.mjs");
  const dom = new JSDOM(`<!DOCTYPE html><html><body><div id="root">
    <p>&lt;blindbox_ops job_id="job_py" nonce="bbx_py"&gt;<br>&lt;file_write path="app.py" op="create"&gt;<br>ROOT = Path(<strong>file</strong>).resolve().parent<br>class T:</p>
    <pre><code>def test_pe(self):
    return True</code></pre>
    <p>if <strong>name</strong> == "<strong>main</strong>":<br>    pass<br>&lt;/file_write&gt;&lt;/blindbox_ops&gt;</p>
  </div></body></html>`);
  const out = extractResponsePreservingCode(dom.window.document.getElementById("root"));
  assert.ok(out.includes("Path(__file__)"), `Expected __file__ restored: ${out}`);
  assert.ok(out.includes('if __name__ == "__main__":'), `Expected __name__/__main__ restored: ${out}`);
  assert.ok(!out.includes("```"), `Must NOT inject stray code fences inside <file_write>: ${out}`);
  assert.ok(out.includes("    def test_pe(self):"), `Expected 4-space indentation restored: ${out}`);
});

test("v3.8.0 parseWorkerResponse never truncates a live multi-file <blindbox_ops> stream after first </file_write>", async () => {
  const { parseWorkerResponse } = await import("../dist/lib/delimiter.mjs");
  const partialLiveStream = `<blindbox_ops job_id="job_382k" nonce="bbx_382k">
<file_write path="C:\\temp\\localscope\\backend\\__init__.py" op="create">
"""LocalScope package."""
</file_write>
<file_write path="C:\\temp\\localscope\\backend\\pe_parser.py" op="create">
def parse_pe(path):
    # still streaming 382KB...`;

  // While streaming is active, relaxed parse MUST return incomplete (never chop after file 1!)
  const midStream = parseWorkerResponse(partialLiveStream, "job_382k", "bbx_382k", true, true);
  assert.equal(midStream.kind, "incomplete", "Must NOT rescue file 1 while <blindbox_ops> is still streaming!");

  // Once the full </blindbox_ops> arrives, strict parse returns ALL files intact
  const completedStream = `${partialLiveStream}
    return {"ok": True}
</file_write>
</blindbox_ops>
<blindbox_summary nonce="bbx_382k">- Created backend package and PE parser</blindbox_summary>`;
  const done = parseWorkerResponse(completedStream, "job_382k", "bbx_382k", false, false);
  assert.equal(done.kind, "ops");
  assert.ok(done.opsXml.includes("__init__.py") && done.opsXml.includes("pe_parser.py"));
});

test("v3.8.0 DefaultDomAdapter extracts Gemini 4 React/StyleX Turn 2 response even on nonce drift or plain text", async () => {
  const { JSDOM } = await import("jsdom");
  const { DefaultDomAdapter } = await import("../dist/lib/domAdapter.mjs");
  // Simulate Gemini 4 React/StyleX DOM with NO <user-query> or <model-response> tags:
  // Turn 1 wrote a file with bbx_turn1, Turn 2 prompt arrived, and Turn 2 assistant reused bbx_turn1!
  const dom = new JSDOM(`<!DOCTYPE html><html><body><main>
    <div class="turn-wrap">
      <div class="user-bubble">You are OrbitAgents, Protocol (job_id="job_t2" nonce="bbx_turn1")...</div>
      <div class="assistant-reply"><p>&lt;blindbox_ops job_id="job_t2" nonce="bbx_turn1"&gt;&lt;file_write path="math_utils.py"&gt;x=1&lt;/file_write&gt;&lt;/blindbox_ops&gt;</p></div>
    </div>
    <div class="turn-wrap">
      <div class="user-bubble">[LOCAL TOOL RESULTS for job_id="job_t2"] Updated math_utils.py. [T2/0 job_id="job_t2" nonce="bbx_turn2"]</div>
      <div class="assistant-reply"><p>&lt;blindbox_out job_id="job_t2" nonce="bbx_turn1"&gt;Created math_utils.py and verified tests pass!&lt;/blindbox_out&gt;&lt;blindbox_summary nonce="bbx_turn1"&gt;- Done&lt;/blindbox_summary&gt;</p></div>
    </div>
  </main></body></html>`);
  const adapter = new DefaultDomAdapter(dom.window.document);
  const out = adapter.getLatestResponseText("bbx_turn2");
  assert.ok(out.includes("Created math_utils.py and verified tests pass!"), `Expected Turn 2 output rescued despite drifted nonce, got: ${out}`);
  assert.ok(!out.includes("<file_write"), "Must NOT regress back to Turn 1's old response!");

  // Regression guard: tiny UI badge like "SVG" inside generic [class*="response"] must NEVER be extracted!
  const domChip = new JSDOM(`<!DOCTYPE html><html><body><main>
    <div class="user-bubble">You are OrbitAgents, Protocol (job_id="job_svg" nonce="bbx_svg")...</div>
    <div class="response-chip">SVG</div>
  </main></body></html>`);
  const adapterChip = new DefaultDomAdapter(domChip.window.document);
  assert.equal(adapterChip.getLatestResponseText("bbx_svg"), "", "Must NEVER extract a 3-letter 'SVG' chip as response!");
});

test("v3.8.0 extractResponsePreservingCode never leaks Gemini 4 thought header or 'Gemini said' while <message-content> is empty", async () => {
  const { JSDOM } = await import("jsdom");
  const { DefaultDomAdapter, extractResponsePreservingCode } = await import("../dist/lib/domAdapter.mjs");
  const domThinking = new JSDOM(`<!DOCTYPE html><html><body><main>
    <user-query>Audit localscope</user-query>
    <model-response>
      <div class="thoughts-header">Translating system bridge requests into standard execution parameters</div>
      <span class="cdk-visually-hidden">Gemini said</span>
      <message-content></message-content>
    </model-response>
  </main></body></html>`);
  const mr = domThinking.window.document.querySelector("model-response");
  assert.equal(extractResponsePreservingCode(mr), "", "Empty <message-content> must NOT fall back to thought header or 'Gemini said'");
  const adapter = new DefaultDomAdapter(domThinking.window.document);
  assert.equal(adapter.getLatestResponseText("bbx_audit"), "", "getLatestResponseText must stay empty while Neon High is still thinking");

  // Once real content arrives inside <message-content>, extract ONLY the real answer (no thought header / 'Gemini said')
  domThinking.window.document.querySelector("message-content").innerHTML =
    '<p>&lt;blindbox_out job_id="job_a" nonce="bbx_audit"&gt;Audit complete.&lt;/blindbox_out&gt;</p>';
  const extracted = adapter.getLatestResponseText("bbx_audit");
  assert.ok(extracted.includes("Audit complete."), `Expected real answer, got: ${extracted}`);
  assert.ok(!extracted.includes("Translating system bridge"), "Must NOT leak thinking headline into response");
  assert.ok(!extracted.includes("Gemini said"), "Must NOT leak 'Gemini said' heading into response");
});

test("v3.8.0 buildContextualExtraTools ignores [MATCHED WORKSPACE FILES] after [REQUEST]", () => {
  const instr = `[PROJECT RULES & PERSISTENT MEMORY]
AGENTS.md mentions process kill debug mcp.
[WORKSPACE]
process_manager.rs
gui_window.ts

[REQUEST]
Explain the architecture of parser.ts

[MATCHED WORKSPACE FILES]
- process_manager.rs
- gui_window.ts
- debug_helper.py`;
  const prompt = buildWorkerPrompt("job_scope", "bbx_12345678", instr, {
    crudEnabled: true,
    isOrchestrator: true,
    writeFiles: ["**"],
  });
  assert.ok(!prompt.includes("<process_kill"), "Must NOT inject <process_kill> from [MATCHED WORKSPACE FILES]");
  assert.ok(!prompt.includes("<gui_action"), "Must NOT inject <gui_action> from [MATCHED WORKSPACE FILES]");
  assert.ok(!prompt.includes("<debug_start"), "Must NOT inject <debug_start> from [MATCHED WORKSPACE FILES]");
  assert.ok(!prompt.includes("<mcp_call"), "Must NOT inject <mcp_call> from AGENTS.md");

  // Server/port/process audit prompt must expose safe read-only <port_list>/<process_list>
  // without dumping scary GUI/kill tags (<process_kill>, <gui_action>, <clipboard_get>, <read_screen>)!
  const portAuditPrompt = buildWorkerPrompt(
    "job_port",
    "bbx_87654321",
    "[REQUEST]\nKiểm tra cổng 8765 có tiến trình treo không và test HTTP GET /api/health",
    { crudEnabled: true, isOrchestrator: true, writeFiles: ["_all"] }
  );
  assert.ok(portAuditPrompt.includes("<port_list"), "Expected read-only <port_list> for port check");
  assert.ok(!portAuditPrompt.includes("<process_kill"), "Must NOT inject <process_kill> on read-only port audit");
  assert.ok(!portAuditPrompt.includes("<gui_action"), "Must NOT inject <gui_action> on server/port audit");
  assert.ok(!portAuditPrompt.includes("<clipboard_get"), "Must NOT inject <clipboard_get> on server/port audit");
  assert.ok(!portAuditPrompt.includes("write scope: _all"), "Must format _all cleanly as workspace files");
});

test("v3.8.0+ Live-Fix: parseWorkerResponse rescues <run_script> when </blindbox_request> is HTML-escaped or omitted on settled stream", () => {
  // Case A: Mixed raw opening tag inside code fence + HTML-escaped closing tag outside fence
  const mixedEscaped = `<blindbox_request job_id="job_rs1" nonce="bbx_b7930631">
<run_script lang="powershell">
$ErrorActionPreference = 'Stop'
Write-Output "OK"
</run_script>
&lt;/blindbox_request&gt;`;
  const parsedMixed = parseWorkerResponse(mixedEscaped, "job_rs1", "bbx_b7930631", false, false);
  assert.equal(parsedMixed.kind, "request", `Expected strict request parse for mixed escaped closing tag, got: ${JSON.stringify(parsedMixed)}`);
  assert.ok(parsedMixed.requestXml.includes('$ErrorActionPreference'));

  // Case B: Model omitted </blindbox_request> after closing </run_script> on a settled stream (5.8KB Default Turn 2 failure!)
  const unclosedReq = `<blindbox_request job_id="job_rs2" nonce="bbx_b7930631">
<run_script lang="powershell">
$ErrorActionPreference = 'Stop'
Get-ChildItem C:\\temp\\localscope-bench\\localscope
</run_script>
\`\`\``;
  // While streaming is active, must stay incomplete (never truncate mid-stream!)
  assert.equal(parseWorkerResponse(unclosedReq, "job_rs2", "bbx_b7930631", true, true).kind, "incomplete");
  // Once stream settled (isStreamingActive=false, allowRelaxed=true), must rescue cleanly!
  const parsedSettled = parseWorkerResponse(unclosedReq, "job_rs2", "bbx_b7930631", true, false);
  assert.equal(parsedSettled.kind, "request", `Expected settled rescue for unclosed <blindbox_request><run_script>, got: ${JSON.stringify(parsedSettled)}`);
  assert.ok(parsedSettled.requestXml.includes("<run_script"));
  assert.ok(parsedSettled.requestXml.includes("Get-ChildItem"));

  // Case C: Bare <run_script> without outer <blindbox_request> wrapper on settled stream
  const bareScript = `<run_script lang="python">print("hello")</run_script>`;
  const parsedBare = parseWorkerResponse(bareScript, "job_rs3", "bbx_11223344", true, false);
  assert.equal(parsedBare.kind, "request");
  assert.ok(parsedBare.requestXml.includes('print("hello")'));
});

test("v4.0.1 Live-Fix: buildWorkerPrompt excludes pc_gui/process_kill on 1-click, Web GUI, and post-split [AVAILABLE SKILLS]", () => {
  const turn1Body = `[REQUEST]
# TASK T1: LOCALSCOPE
- 1-click mẫu + kéo-thả upload, Web GUI hiển thị biểu đồ SVG, tắt sạch server sau test.
<!-- ORBIT_CONTEXT_FILE_SPLIT -->
[AVAILABLE SKILLS]
- ui-systems-designer: Use for web apps, desktop tool panels, dashboards...
- systematic-debugger: debugging workflow
---
Completed tool outputs so far:
--- WEB_SEARCH ---
screenshot click desktop gui`;
  const prompt = buildWorkerPrompt("job_t1", "bbx_12345678", turn1Body, {
    crudEnabled: true,
    isOrchestrator: false,
    writeFiles: ["**"],
  });
  assert.ok(!prompt.includes("<gui_action"), "Must NOT inject <gui_action> on 1-click/Web GUI/post-split skills");
  assert.ok(!prompt.includes("<open_app"), "Must NOT inject <open_app> on 1-click/Web GUI/post-split skills");
  assert.ok(!prompt.includes("<clipboard_get"), "Must NOT inject <clipboard_get> on 1-click/Web GUI/post-split skills");
  assert.ok(!prompt.includes("<process_kill"), "Must NOT inject <process_kill> on 'tắt sạch server'");
  assert.ok(prompt.includes("authorized local development and defensive-testing workspace"));

  // Auto-linkified duplicate URLs inside <file_write> (e.g. SVG_NS) must be cleanly unwrapped!
  const mangledOps = `<blindbox_ops job_id="job_u1" nonce="bbx_12345678"><file_write path="static/app.js" op="create">const SVG_NS = "[http://www.w3.org/2000/svg](http://www.w3.org/2000/svg)";</file_write></blindbox_ops><blindbox_summary nonce="bbx_12345678">- wrote app.js</blindbox_summary>`;
  const parsedOps = parseWorkerResponse(mangledOps, "job_u1", "bbx_12345678");
  assert.equal(parsedOps.kind, "ops");
  assert.ok(parsedOps.opsXml.includes('const SVG_NS = "http://www.w3.org/2000/svg";'), `Expected unwrapped SVG_NS, got: ${parsedOps.opsXml}`);
});

test("v4.1.0 buildWorkerPrompt includes CDATA guidance for JS/TS/Shell template literals with $", () => {
  const prompt = buildWorkerPrompt("job_v410", "bbx_41004100", "Build static/app.js with template literals", {
    crudEnabled: true,
    isOrchestrator: false,
    writeFiles: ["static/**"],
  });
  assert.ok(prompt.includes("<![CDATA[...]]>"), "Expected CDATA guidance in worker prompt");
  const orchPrompt = buildWorkerPrompt("job_v410o", "bbx_41004101", "Build app", {
    crudEnabled: true,
    isOrchestrator: true,
    writeFiles: ["**"],
    availableSubWorkers: 3,
  });
  assert.ok(orchPrompt.includes("<![CDATA[...]]>"), "Expected CDATA guidance in orchestrator prompt");
});
