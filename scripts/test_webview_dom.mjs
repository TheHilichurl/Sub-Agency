import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = process.cwd();
const extPath = path.join(root, "vscode-extension", "extension.js");
const { JSDOM } = require(path.join(root, "extension", "node_modules", "jsdom"));

const src = fs.readFileSync(extPath, "utf8");

// 1. Verify full extension.js syntax (Node side)
new vm.Script(src, { filename: "extension.js" });

// 2. Extract buildChatWebviewHtml(...) template and instantiate it cleanly
const startIdx = src.indexOf("function buildChatWebviewHtml(");
assert.ok(startIdx >= 0, "Could not locate buildChatWebviewHtml() in extension.js");
const endIdx = src.indexOf("function writeWorkspaceDiagnosticsSnapshot(", startIdx);
assert.ok(endIdx > startIdx, "Could not locate end of buildChatWebviewHtml()");

const fnSource = src.slice(startIdx, endIdx);
const sandbox = { module: {}, exports: {} };
vm.runInNewContext(`${fnSource}\nmodule.exports = { buildChatWebviewHtml };`, sandbox);
const html = sandbox.module.exports.buildChatWebviewHtml(false, 0);
assert.ok(html.includes("v4.0.6"), "Expected v4.0.6 badge in rendered Webview HTML");
assert.ok(html.includes("cfgZeroDomBtn"), "Expected Zero-DOM Turbo toggle in Settings modal");

const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(scriptMatch && scriptMatch[1], "Could not extract inline <script> from Webview HTML");
const inlineScript = scriptMatch[1];

// Verify inline script syntax strictly
new vm.Script(inlineScript, { filename: "webview-inline.js" });

// 3. Boot full JSDOM Webview & exercise all v0.9.0 interactive flows!
const dom = new JSDOM(html.replace(/<script>[\s\S]*?<\/script>/, ""), {
  url: "https://orbitagents.local/",
  pretendToBeVisual: true,
  runScripts: "dangerously",
});
const { window } = dom;
const postedMessages = [];
window.acquireVsCodeApi = () => ({
  postMessage: (m) => postedMessages.push(m),
  getState: () => ({}),
  setState: () => {},
});
let fakeRafTs = 1000;
const uncaughtErrors = [];
window.addEventListener("error", (ev) => uncaughtErrors.push(ev.error || ev.message));
window.requestAnimationFrame = (cb) => {
  fakeRafTs += 60;
  cb(fakeRafTs);
  return 1;
};
window.cancelAnimationFrame = () => {};
window.HTMLElement.prototype.scrollTo = () => {};

// Execute webview script inside JSDOM window context
const scriptEl = window.document.createElement("script");
scriptEl.textContent = inlineScript;
window.document.body.appendChild(scriptEl);

const sendMsg = (data) => {
  window.dispatchEvent(new window.MessageEvent("message", { data }));
};

// Test A: Status update with v0.9.0 fields (auto_verify_edits, safe_cmd_gate, bg_processes, customCommands)
sendMsg({
  type: "status",
  online: true,
  hasAgentsMd: true,
  customCommands: [{ key: "/deploy", label: "/deploy", desc: "Deploy build", template: "Run deploy " }],
  caps: {
    app_version: "0.9.0",
    selected_model: "4 Neon (High)",
    orchestrator_model: "4 Neon",
    orchestrator_effort: "High",
    worker_model: "4 Hydrogen",
    worker_effort: "High",
    auto_verify_edits: true,
    safe_cmd_gate: false,
    bg_processes: [{ id: "dev", pid: 1234, cmd: "npm run dev", running: true }],
    total_slots: 3,
    slots: [],
  },
});
const bgPill = window.document.getElementById("bgPill");
assert.ok(bgPill.classList.contains("show"), "Expected bgPill visible when bg_processes running");
assert.ok(bgPill.textContent.includes("1 bg"), `Unexpected bgPill text: ${bgPill.textContent}`);

// Test B: User message renders BOTH ⑂ Fork and ↩ Undo to this point
sendMsg({
  type: "userMessage",
  msgId: "u_test_1",
  text: "Analyze modskin.lua",
  files: ["modskin.lua"],
  timestamp: Date.now(),
});
const userRowText = window.document.querySelector(".user-row").textContent;
assert.ok(userRowText.includes("Fork"), "Missing Fork button on user message");
assert.ok(userRowText.includes("Undo to this point"), "Missing Undo button on user message");

// Test C: Stream Sanitizer — Vietnamese preamble + unclosed <blindbox_request> NEVER leaks XML!
sendMsg({ type: "busyStart", label: "Connecting..." });
sendMsg({
  type: "busyProgress",
  stage: "plan_update",
  detail: JSON.stringify([
    { title: "Analyze modskin.lua", status: "in_progress" },
    { title: "Write report", status: "pending" },
  ]),
});
sendMsg({
  type: "busyProgress",
  stage: "stream_delta",
  detail: JSON.stringify({
    text:
      'Kế hoạch thực hiện ngắn:\n1. Phân tích modskin.lua\n\n<blindbox_request job_id="job_123" nonce="bbx_1">\n<update_plan steps="a:in_progress" />\n<file_info path="modskin.lua" />',
    thinking_chars: 240,
    thinking_sec: 7,
    total_chars: 180,
  }),
});
const liveHtml = window.document.getElementById("messages").innerHTML;
assert.ok(!liveHtml.includes("blindbox_request"), "Leaked blindbox_request into Webview DOM!");
assert.ok(!liveHtml.includes("update_plan"), "Leaked update_plan into Webview DOM!");
assert.ok(!liveHtml.includes("file_info"), "Leaked file_info into Webview DOM!");

// Test D: Live Loading Status + Compact Live Activity Accordion + Thought + Per-Tool Clickable Row
sendMsg({
  type: "busyProgress",
  stage: "loading_status",
  detail: "Loading Gemini page… (6s)",
});
const loadingHdr = window.document.querySelector(".live-acc-hdr");
assert.ok(loadingHdr && loadingHdr.textContent.includes("Loading Gemini page"), `Expected Loading Gemini header, got: ${loadingHdr?.textContent}`);

sendMsg({
  type: "busyProgress",
  stage: "tool_activity",
  detail: JSON.stringify({
    role: "Lead",
    turn: 1,
    thought_sec: 12,
    thought_preview: "Inspecting modskin.lua outline and checking VRAM caches.",
    items: [
      { kind: "read", label: "Read modskin.lua (L1–600)", file: "modskin.lua", line: 1 },
      { kind: "cmd", label: "Ran cargo check --quiet" },
    ],
  }),
});
const accHdr = window.document.querySelector(".live-acc-hdr");
assert.ok(accHdr, "Expected compact .live-acc-hdr during live execution");
assert.ok(accHdr.textContent.includes("Ran cargo check"), `Unexpected live header: ${accHdr.textContent}`);

// Advance TASK PLAN so final step is actively in_progress (no untouched pending steps left)
sendMsg({
  type: "busyProgress",
  stage: "plan_update",
  detail: JSON.stringify([
    { title: "Analyze modskin.lua", status: "done" },
    { title: "Write report", status: "in_progress" },
  ]),
});

// Test E: Final Assistant Turn renders Antigravity nested `Worked for ...` + Thought + Clickable File + Completed TASK PLAN
sendMsg({
  type: "assistantResult",
  elapsedSec: 42,
  isOrchestrator: true,
  markdown: "## Done\nEverything verified cleanly.",
  stepLog: [{ stage: "subworkers_dispatched", detail: "Delegated 2: w1 [researcher · 4 Hydrogen], w2 [reviewer · 4 Hydrogen]" }],
  activityLog: [
    {
      role: "Lead",
      thought_sec: 12,
      thought_preview: "Inspecting modskin.lua outline and checking VRAM caches.",
      items: [
        { kind: "read", label: "Read modskin.lua (L1–600)", file: "modskin.lua", line: 1 },
        { kind: "cmd", label: "Ran cargo check --quiet" },
      ],
    },
  ],
  completed: [{ job_id: "j1", task_name: "Lead Orchestrator", assigned_slot_id: "slot_1", verify_status: "PASS" }],
  failed: [],
  fileDiffs: [{ path: "demo.js", backup_id: "b1", added_lines: 5, removed_lines: 1 }],
});
const workedToggle = window.document.querySelector(".worked-toggle");
assert.ok(workedToggle.textContent.includes("Worked for 42s"), `Unexpected workedToggle: ${workedToggle.textContent}`);
const grpHdr = window.document.querySelector(".act-group-hdr");
assert.ok(grpHdr && grpHdr.textContent.includes("Explored 1 file, ran 1 command"), `Unexpected group summary: ${grpHdr?.textContent}`);
const thoughtRow = window.document.querySelector(".act-line.thought");
assert.ok(thoughtRow && thoughtRow.textContent.includes("Thought for 12s"), "Missing Thought for 12s row");
const thoughtBody = window.document.querySelector(".thought-body");
assert.ok(thoughtBody && thoughtBody.textContent.includes("VRAM caches"), "Missing expandable thought body");
const planSteps = Array.from(window.document.querySelectorAll(".plan-step"));
assert.ok(planSteps.length === 2 && planSteps.every((el) => el.classList.contains("done")), "Expected all TASK PLAN steps finalized as done");
// X6 Quick Commit button in Review Changes bar
const reviewBarText = window.document.getElementById("reviewChangesBar").textContent;
assert.ok(reviewBarText.includes("Review All"), "Missing Review All multi-diff button in Review Changes bar");
assert.ok(reviewBarText.includes("Keep All") && reviewBarText.includes("Undo All"), "Missing Keep All / Undo All buttons in Review Changes bar");
assert.ok(reviewBarText.includes("Commit"), "Missing Quick Commit button in Review Changes bar");

// Test F: F3 Command Safety Gate interactive card
sendMsg({
  type: "assistantResult",
  elapsedSec: 3,
  isOrchestrator: false,
  markdown: '<!--ORBIT_CMD_APPROVAL:{"command":"git reset --hard HEAD~1","reason":"hard Git reset"}-->\nConfirm?',
  completed: [{ job_id: "j2", task_name: "Single Agent 1" }],
  failed: [],
});
const allAskBtns = Array.from(window.document.querySelectorAll(".ask-opt-btn")).map((b) => b.textContent);
assert.ok(allAskBtns.includes("Allow Once") && allAskBtns.includes("Deny"), "Missing Command Safety Gate Allow/Deny buttons");

// Test G (v1.0.4): Queueing multiple prompts + Direct Interrupt atomic send (no double-dispatch!)
postedMessages.length = 0;
sendMsg({ type: "busyStart", label: "Thinking on Run 1..." });
const promptEl = window.document.getElementById("prompt");
const actionBtn = window.document.getElementById("actionBtn");
promptEl.value = "Queued prompt A";
actionBtn.click();
promptEl.value = "Queued prompt B";
actionBtn.click();
const queueTray = window.document.getElementById("queueTray");
assert.ok(queueTray.classList.contains("show"), "Expected queueTray visible with 2 queued prompts");
assert.equal(window.document.querySelectorAll(".queue-item").length, 2, "Expected 2 items in queueTray");
assert.equal(postedMessages.filter((m) => m.type === "sendPrompt").length, 0, "Queued prompts must wait while busy");

// Click Direct on Queued prompt A -> MUST send ONE atomic { type: "sendPrompt", interrupt: true } and NO separate stopRun!
const firstDirectBtn = window.document.querySelector(".queue-item .q-btn");
firstDirectBtn.click();
assert.equal(postedMessages.filter((m) => m.type === "stopRun").length, 0, "Direct interrupt must NOT fire separate stopRun");
const directMsgs = postedMessages.filter((m) => m.type === "sendPrompt");
assert.equal(directMsgs.length, 1, "Expected exactly 1 atomic interrupt sendPrompt");
assert.equal(directMsgs[0].text, "Queued prompt A");
assert.equal(directMsgs[0].interrupt, true);
assert.equal(window.document.querySelectorAll(".queue-item").length, 1, "Queued prompt B should remain queued");

// Test H (v1.1.2): Theme + Accent Color live preview, CSS variable sync (--accent-rgb/--accent-soft), Cancel revert, & live thinking headline
const settingsTopBtn = window.document.getElementById("settingsTopBtn");
settingsTopBtn.click();
const cfgTheme = window.document.getElementById("cfgTheme");
cfgTheme.value = "emerald-noir";
cfgTheme.dispatchEvent(new window.Event("change"));
assert.equal(window.document.documentElement.getAttribute("data-theme"), "emerald-noir", "Expected live preview data-theme on html");
assert.equal(window.document.body.getAttribute("data-theme"), "emerald-noir", "Expected live preview data-theme on body");
const emeraldSwatch = window.document.querySelector('.swatch-dot[data-accent="#10b981"]');
emeraldSwatch.click();
assert.equal(window.document.documentElement.style.getPropertyValue("--accent").trim(), "#10b981", "Expected --accent updated to #10b981");
assert.equal(window.document.documentElement.style.getPropertyValue("--accent-rgb").trim(), "16, 185, 129", "Expected --accent-rgb computed for dynamic borders/bubbles");
assert.ok(window.document.documentElement.style.getPropertyValue("--border").includes("16, 185, 129"), "Expected --border derived from chosen accent RGB");
// Cancel must revert back to saved purple-onyx!
window.document.getElementById("orchCancelBtn").click();
assert.equal(window.document.documentElement.getAttribute("data-theme"), "purple-onyx", "Cancel should revert theme preview");
assert.equal(window.document.documentElement.style.getPropertyValue("--accent-rgb").trim(), "139, 92, 246", "Cancel should revert accent RGB");
// Save & Sync commits permanently!
settingsTopBtn.click();
cfgTheme.value = "obsidian-carbon";
cfgTheme.dispatchEvent(new window.Event("change"));
const cyanSwatch = window.document.querySelector('.swatch-dot[data-accent="#06b6d4"]');
cyanSwatch.click();
window.document.getElementById("orchSaveBtn").click();
assert.equal(window.document.documentElement.getAttribute("data-theme"), "obsidian-carbon", "Save should persist obsidian-carbon theme");
assert.equal(window.document.documentElement.style.getPropertyValue("--accent-rgb").trim(), "6, 182, 212", "Save should persist Cyan accent RGB");
const savePrefMsg = postedMessages.find((m) => m.type === "saveUiPrefs");
assert.ok(savePrefMsg && savePrefMsg.prefs.theme === "obsidian-carbon" && savePrefMsg.prefs.accent === "#06b6d4", "Expected saveUiPrefs posted to VS Code");

// Live thinking headline in stream_delta updates accordion header cleanly
sendMsg({ type: "busyStart", label: "Connecting..." });
sendMsg({
  type: "busyProgress",
  stage: "stream_delta",
  detail: JSON.stringify({ text: "", thinking_chars: 180, thinking_text: "**Checking Windows desktop layout**\nLooking at windows..." }),
});
const liveHdrNow = window.document.querySelector(".live-acc-hdr");
assert.ok(liveHdrNow && liveHdrNow.textContent.includes("Checking Windows desktop layout"), `Expected live thinking headline, got: ${liveHdrNow?.textContent}`);

// Test I (v2.4.0): Dynamic Model Catalog Discovery (Hydrogen -> Helium + Multi-Provider Claude/DeepSeek)
sendMsg({
  type: "status",
  online: true,
  caps: {
    app_version: "2.4.0",
    selected_model: "4 Hydrogen (High)",
    orchestrator_model: "Neon",
    orchestrator_effort: "High",
    worker_model: "4 Hydrogen",
    worker_effort: "Medium",
    providers: [
      { id: "gemini", display_name: "Google Gemini", enabled_slots: 2, online_slots: 2, models_count: 3 },
      { id: "claude", display_name: "Anthropic Claude", enabled_slots: 1, online_slots: 1, models_count: 1 },
    ],
    available_models: [
      { id: "gemini:pro", provider: "gemini", name: "Neon", display_name: "Neon", subtitle: "Deeper analysis", tier: "pro", supports_effort: true, aliases: ["4 Neon", "Neon"] },
      { id: "gemini:fast", provider: "gemini", name: "Helium", display_name: "Helium", subtitle: "Everyday help", tier: "fast", supports_effort: true, aliases: ["Helium", "4 Hydrogen", "Hydrogen"] },
      { id: "claude:sonnet-4", provider: "claude", name: "Claude Sonnet 4", display_name: "Claude Sonnet 4", subtitle: "Balanced coding", tier: "pro", supports_effort: true, aliases: [] },
    ],
    quota_by_model: {
      Helium: { model_family: "Helium", avg_remaining_percent: 96, slots_counted: 2 },
    },
    total_slots: 3,
    slots_info: [],
  },
});
const gemBtns = Array.from(window.document.querySelectorAll("#popDynamicModels [data-model]")).map((b) => b.getAttribute("data-model"));
assert.deepEqual(gemBtns, ["Neon", "Helium"], `Expected Gemini tab model cards, got: ${JSON.stringify(gemBtns)}`);
const provTabs = Array.from(window.document.querySelectorAll("#popDynamicModels .prov-tab"));
assert.ok(provTabs.length >= 2, `Expected provider tabs, got ${provTabs.length}`);
const claudeTab = provTabs.find((t) => t.textContent.includes("Claude"));
assert.ok(claudeTab, "Expected Claude provider tab");
claudeTab.click();
const claudeBtns = Array.from(window.document.querySelectorAll("#popDynamicModels [data-model]")).map((b) => b.getAttribute("data-model"));
assert.deepEqual(claudeBtns, ["Claude Sonnet 4"], `Expected Claude tab model card, got: ${JSON.stringify(claudeBtns)}`);
// Return to Gemini tab for subsequent assertions
const gemTab = Array.from(window.document.querySelectorAll("#popDynamicModels .prov-tab")).find((t) => t.textContent.includes("Gemini"));
if (gemTab) gemTab.click();
const popOrchHintNow = window.document.getElementById("popOrchHint");
assert.ok(popOrchHintNow && popOrchHintNow.textContent.includes("Worker: Helium"), `Expected legacy 4 Hydrogen resolved to Helium in hint, got: ${popOrchHintNow?.textContent}`);

// Test J (v2.5.0): Grouped Provider Headers, Per-Model Effort Matrix, and Sticky Effort Memory (Hydrogen/Helium High)
sendMsg({
  type: "uiPrefs",
  prefs: {
    effortByModel: { "gemini:fast": "High", "gemini:pro": "Low" },
  },
});
sendMsg({
  type: "status",
  online: true,
  caps: {
    app_version: "2.5.0",
    selected_model: "Neon (Low)",
    orchestrator_model: "Neon",
    orchestrator_effort: "High",
    worker_model: "Helium",
    worker_effort: "Medium",
    providers: [
      { id: "gemini", display_name: "Google Gemini", enabled_slots: 1, online_slots: 1, models_count: 2 },
      { id: "claude", display_name: "Anthropic Claude", enabled_slots: 1, online_slots: 1, models_count: 2 },
      { id: "deepseek", display_name: "DeepSeek Chat", enabled_slots: 1, online_slots: 1, models_count: 2 },
    ],
    available_models: [
      { id: "gemini:pro", provider: "gemini", name: "Neon", display_name: "Neon", subtitle: "Deeper analysis", tier: "pro", supports_effort: true, efforts: ["Low", "Medium", "High"], aliases: [] },
      { id: "gemini:fast", provider: "gemini", name: "Helium", display_name: "Helium", subtitle: "Everyday help", tier: "fast", supports_effort: true, efforts: ["Low", "Medium", "High"], aliases: ["4 Hydrogen"] },
      { id: "claude:opus-4", provider: "claude", name: "Claude Opus 4", display_name: "Claude Opus 4", subtitle: "Deep architecture", tier: "ultra", supports_effort: true, efforts: ["Low", "Medium", "High", "Max"], aliases: [] },
      { id: "deepseek:r1", provider: "deepseek", name: "DeepSeek R1", display_name: "DeepSeek R1", subtitle: "DeepThink Reasoning", tier: "pro", supports_effort: false, efforts: [], aliases: [] },
    ],
    total_slots: 1,
    slots_info: [],
  },
});
const provTabTexts = Array.from(window.document.querySelectorAll("#popDynamicModels .prov-tab")).map((el) => el.textContent);
assert.ok(provTabTexts.some((t) => t.includes("Gemini")), "Expected Gemini provider tab");
assert.ok(provTabTexts.some((t) => t.includes("Claude")), "Expected Claude provider tab");
assert.ok(provTabTexts.some((t) => t.includes("DeepSeek")), "Expected DeepSeek provider tab");

// Select Helium -> MUST automatically restore sticky "High" effort remembered under Hydrogen/Helium!
postedMessages.length = 0;
window.document.querySelector('#popDynamicModels [data-model="Helium"]').click();
assert.equal(window.document.getElementById("effortLabel").textContent, "High", "Helium should restore sticky High effort");
const helMsg = postedMessages.find((m) => m.type === "setModelDirect");
assert.ok(helMsg && helMsg.selected_model === "Helium" && helMsg.thinking_level === "High", `Expected Helium High direct config, got: ${JSON.stringify(helMsg)}`);

// Switch to Claude tab and select Claude Opus 4 -> Effort Strip MUST offer "Max" option specific to Claude Opus!
Array.from(window.document.querySelectorAll("#popDynamicModels .prov-tab")).find((t) => t.textContent.includes("Claude")).click();
window.document.querySelector('#popDynamicModels [data-model="Claude Opus 4"]').click();
const opusEffPills = Array.from(window.document.querySelectorAll("#popEffortStrip .pop-effort-pill")).map((b) => b.textContent);
assert.ok(opusEffPills.includes("Max"), `Claude Opus effort strip should include Max, got: ${JSON.stringify(opusEffPills)}`);

// Switch to DeepSeek tab and select DeepSeek R1 -> Effort anchor MUST hide cleanly + dedicated DeepThink & Search pills shown!
Array.from(window.document.querySelectorAll("#popDynamicModels .prov-tab")).find((t) => t.textContent.includes("DeepSeek")).click();
window.document.querySelector('#popDynamicModels [data-model="DeepSeek R1"]').click();
assert.equal(window.document.getElementById("effortAnchor").style.display, "none", "DeepSeek R1 should hide effort dropdown");
assert.ok(window.document.getElementById("dsSearchPill"), "Expected DeepSeek dedicated Search toggle pill");

// Test K (v3.0.0): Non-purple accent neutralizes purple-onyx surface base + History drawer shows preview & delete button
sendMsg({ type: "uiPrefs", prefs: { theme: "purple-onyx", accent: "#f59e0b" } });
assert.equal(
  window.document.documentElement.style.getPropertyValue("--surface").trim(),
  "#16161a",
  "Non-purple accent on default theme must neutralize purple surface tint"
);
sendMsg({
  type: "historyList",
  items: [
    { sessionKey: "s1", title: "đọc cái này đi · 03:40", preview: "Phân tích xong rồi", updatedAt: Date.now(), count: 2 },
  ],
});
assert.ok(window.document.querySelector("#historyDrawer .hist-item")?.textContent.includes("Phân tích xong rồi"), "History item should render preview snippet");
postedMessages.length = 0;
window.document.querySelector('#historyDrawer .hist-item button[title="Delete conversation"]').click();
assert.ok(postedMessages.some((m) => m.type === "deleteHistoryItem" && m.sessionKey === "s1"), "Clicking delete must emit deleteHistoryItem");

// Test L (v3.3.0): Explicit per-turn model & provider sent in sendPrompt; Helium NEVER hijacked by Neon & DeepSeek Search stays effort-free
sendMsg({ type: "assistantResult", markdown: "done", elapsedSec: 1, completed: [], failed: [] });
Array.from(window.document.querySelectorAll("#popDynamicModels .prov-tab")).find((t) => t.textContent.includes("Gemini")).click();
window.document.querySelector('#popDynamicModels [data-model="Helium"]').click();
postedMessages.length = 0;
const promptBox = window.document.getElementById("prompt");
const sendActionBtn = window.document.getElementById("actionBtn");
promptBox.value = "test helium explicit turn";
promptBox.dispatchEvent(new window.Event("input", { bubbles: true }));
sendActionBtn.click();
const heliumPromptMsg = postedMessages.find((m) => m.type === "sendPrompt");
assert.ok(
  heliumPromptMsg && heliumPromptMsg.mode === "single" && heliumPromptMsg.model === "Helium (High)" && heliumPromptMsg.provider === "gemini",
  `Expected explicit Helium (High) gemini turn, got: ${JSON.stringify(heliumPromptMsg)}`
);

Array.from(window.document.querySelectorAll("#popDynamicModels .prov-tab")).find((t) => t.textContent.includes("DeepSeek")).click();
window.document.querySelector('#popDynamicModels [data-model="DeepSeek R1"]').click();
window.document.getElementById("dsSearchPill").click();
postedMessages.length = 0;
promptBox.value = "test deepseek search turn";
promptBox.dispatchEvent(new window.Event("input", { bubbles: true }));
sendActionBtn.click();
const dsPromptMsg = postedMessages.find((m) => m.type === "sendPrompt");
assert.ok(
  dsPromptMsg && dsPromptMsg.mode === "single" && dsPromptMsg.model === "DeepSeek R1 (Search)" && dsPromptMsg.provider === "deepseek",
  `Expected explicit DeepSeek R1 (Search) without effort, got: ${JSON.stringify(dsPromptMsg)}`
);

// Test M (v3.4.0): Verified Executed Model & Slot Badge renders cleanly beside Worked for Xs and survives history hydrate
sendMsg({
  type: "assistantResult",
  elapsedSec: 6,
  isOrchestrator: false,
  executedMeta: {
    provider: "gemini",
    model: "Helium (High)",
    lane: "zero_dom",
    slotLabel: "Hili Churl",
  },
  markdown: "Verified badge test OK",
  completed: [
    {
      job_id: "j_v340",
      task_name: "Single Agent 1",
      assigned_slot_id: "slot_hili",
      executed_provider: "gemini",
      executed_model: "Helium (High)",
      executed_lane: "zero_dom",
      executed_slot_label: "Hili Churl",
    },
  ],
  failed: [],
});
const badges = Array.from(window.document.querySelectorAll(".exec-badge"));
assert.ok(badges.length >= 1, "Expected .exec-badge element beside Worked for Xs");
const lastBadge = badges[badges.length - 1].textContent;
assert.ok(
  lastBadge.includes("Gemini") &&
    lastBadge.includes("Helium (High)") &&
    lastBadge.includes("Zero-DOM") &&
    lastBadge.includes("Hili Churl"),
  `Unexpected verified badge text: ${lastBadge}`
);

// Test N (v3.5.0): Single-pass language-aware highlightCode never leaks `class="tok-` HTML or treats CLI `--flag` as comment
sendMsg({
  type: "assistantResult",
  elapsedSec: 3,
  isOrchestrator: false,
  markdown:
    "```powershell\nnpm --prefix extension ci\ncargo test --manifest-path daemon/Cargo.toml --test phase8_crud_plugplay\n```\n\n```lua\nlocal x = 1 -- lua comment\n```",
  completed: [{ job_id: "j_v350_hl", task_name: "Single Agent 1" }],
  failed: [],
});
const codeEls = Array.from(window.document.querySelectorAll(".code-wrap pre code"));
const psCode = codeEls[codeEls.length - 2];
const luaCode = codeEls[codeEls.length - 1];
assert.ok(psCode && luaCode, "Expected rendered powershell and lua code blocks");
assert.ok(
  !psCode.textContent.includes('class="tok-'),
  `PowerShell code block leaked raw HTML attribute: ${psCode.textContent}`
);
assert.ok(
  psCode.textContent.includes("--prefix") && psCode.textContent.includes("--manifest-path"),
  `PowerShell CLI flags must stay intact: ${psCode.textContent}`
);
assert.ok(
  !psCode.innerHTML.includes("tok-cmt"),
  `PowerShell --flags must NOT be highlighted as comments: ${psCode.innerHTML}`
);
assert.ok(
  luaCode.innerHTML.includes('<span class="tok-cmt">-- lua comment</span>'),
  `Lua -- comment must still be highlighted cleanly: ${luaCode.innerHTML}`
);

// Test O (v3.8.0): Multi-Skill Folder Loader UI (path, Open Folder, Load/Reload Skills, custom + built-in list)
const skillsDirEl = window.document.getElementById("cfgSkillsDirPath");
const openSkillsBtn = window.document.getElementById("cfgOpenSkillsDirBtn");
const reloadSkillsBtn = window.document.getElementById("cfgReloadSkillsBtn");
const skillsListEl = window.document.getElementById("cfgSkillsList");
assert.ok(skillsDirEl && openSkillsBtn && reloadSkillsBtn && skillsListEl, "Missing Multi-Skill Folder Loader UI controls");
openSkillsBtn.click();
reloadSkillsBtn.click();
assert.ok(postedMessages.some((m) => m.type === "openSkillsFolder"), "Open Skills Folder button must post openSkillsFolder");
assert.ok(postedMessages.some((m) => m.type === "reloadSkills" && m.notify === true), "Reload Skills button must post reloadSkills");
sendMsg({
  type: "skillsCatalog",
  toast: "Đã nạp 9 skills (2 từ thư mục + 7 built-in)",
  catalog: {
    skills_dir: "C:\\SubAgentsBridge\\skills",
    total: 9,
    folder_count: 2,
    workspace_count: 0,
    global_count: 0,
    builtin_count: 7,
    skills: [
      { name: "rust-unsafe-audit", description: "Audit unsafe Rust", source: "folder", path: "C:\\SubAgentsBridge\\skills\\rust-unsafe-audit\\SKILL.md" },
      { name: "sql-tuning", description: "Optimize SQL", source: "folder", path: "C:\\SubAgentsBridge\\skills\\sql-tuning.md" },
      { name: "systematic-debugger", description: "Root-cause debugger", source: "builtin", path: "" },
    ],
  },
});
assert.equal(skillsDirEl.textContent, "C:\\SubAgentsBridge\\skills");
assert.equal(skillsListEl.children.length, 3, "Expected 3 rendered skill rows");
assert.ok(skillsListEl.textContent.includes("rust-unsafe-audit") && skillsListEl.textContent.includes("Folder"));
skillsListEl.children[0].click();
assert.ok(
  window.document.getElementById("prompt").value.startsWith("/skill:rust-unsafe-audit "),
  "Clicking a folder skill should insert /skill:<name> into composer"
);

// Test P (v3.8.0): VS Code Node Extension Host smoke test — catches ReferenceErrors like undefined BRIDGE_DIR!
assert.ok(
  !/\bBRIDGE_DIR\b/.test(src),
  "vscode-extension/extension.js must never reference undefined BRIDGE_DIR (use getBridgeDataDir())"
);
const hostVm = vm.createContext({
  require: (id) => {
    if (id === "vscode") {
      return {
        workspace: {
          workspaceFolders: [{ uri: { fsPath: root } }],
          getConfiguration: () => ({ get: (_k, d) => d }),
        },
        window: {
          showErrorMessage: () => {},
          showInformationMessage: () => {},
          showWarningMessage: () => {},
        },
        env: { clipboard: { writeText: async () => {} }, openExternal: async () => {} },
        Uri: { file: (p) => ({ fsPath: p }) },
        ViewColumn: { One: 1 },
      };
    }
    return require(id);
  },
  module: { exports: {} },
  exports: {},
  __filename: extPath,
  __dirname: path.dirname(extPath),
  process,
  console,
  Buffer,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
});
vm.runInContext(
  src +
    "\n;globalThis.__orbitTestExports = { getBridgeDataDir, getOrbitSkillsDir, scanOrbitSkillsCatalogLocal, discoverCustomSlashCommands };",
  hostVm,
  { filename: "extension.js" }
);
const hostApi = hostVm.__orbitTestExports;
const bridgeDir = hostApi.getBridgeDataDir();
const skillsDir = hostApi.getOrbitSkillsDir();
assert.ok(typeof bridgeDir === "string" && bridgeDir.length > 0, `Invalid getBridgeDataDir(): ${bridgeDir}`);
assert.ok(skillsDir.endsWith(`${path.sep}skills`), `Expected skills subdir, got: ${skillsDir}`);
const localCatalog = hostApi.scanOrbitSkillsCatalogLocal(root);
assert.ok(localCatalog && localCatalog.total >= 7 && localCatalog.builtin_count === 7, `Unexpected local catalog: ${JSON.stringify(localCatalog)}`);
const slashCmds = hostApi.discoverCustomSlashCommands(root);
assert.ok(Array.isArray(slashCmds), "discoverCustomSlashCommands must return an array");

// Test Q (v3.8.0): Account Routing selector & live-stream bubble clears immediately on Auto-failover
const routingSel = window.document.getElementById("cfgRoutingMode");
assert.ok(routingSel, "Expected #cfgRoutingMode selector in Settings modal");
const routingOpts = Array.from(routingSel.options).map((o) => o.value);
assert.deepEqual(routingOpts, ["sticky_session", "drain_one_by_one", "round_robin"]);
sendMsg({ type: "busyStart", label: "Connecting..." });
sendMsg({ type: "busyProgress", stage: "stream_delta", detail: JSON.stringify({ text: "Partial attempt 1 output" }) });
assert.ok(window.document.querySelector(".live-stream-card"), "Expected live stream bubble during attempt 1");
sendMsg({ type: "busyProgress", stage: "failover", detail: "Auto-failover: slot slot_chrome_profile_4 interrupted (FORMAT_ERROR) — routing to another profile (attempt 3/3)" });
assert.equal(window.document.querySelector(".live-stream-card"), null, "Auto-failover must immediately clear stale preview bubble");

// Test R (v3.9.0): Antigravity-grade Task Banner, Adaptive Phase Pill, Live Thought Strip, Welcome-Chrome Guard & Turn Done ✓
sendMsg({ type: "assistantResult", elapsedSec: 1, markdown: "Reset", completed: [{ job_id: "r0" }], failed: [] });
sendMsg({
  type: "busyStart",
  label: "Connecting...",
  taskTitle: "LỆNH KIỂM TOÁN TỪ GIÁM KHẢO (JUDGE AUDIT — CODE FREEZE)",
  modelLabel: "Neon (High)",
});
assert.ok(
  window.document.querySelector(".live-task-name")?.textContent.includes("JUDGE AUDIT"),
  "Expected task title rendered in live task banner"
);
sendMsg({
  type: "busyProgress",
  stage: "step",
  detail: "Adaptive Effort Turn 0: Neon (Low) (fast tools) → Neon (High) (deep analysis)",
});
assert.ok(
  window.document.querySelector(".live-phase-pill")?.textContent.includes("Neon (Low) → Neon (High)"),
  "Expected Adaptive Effort promoted cleanly to live phase pill"
);
// Welcome-chrome leak guard inside sanitizeStreamForUi
sendMsg({
  type: "busyProgress",
  stage: "stream_delta",
  detail: JSON.stringify({
    text: "Chat\n\nTask\n\ncode\n\nprompt_suggestion\n\nPlan a day trip for me\n\nattach_file\n\nBuild a weekly checklist from my routine",
    thinking_chars: 0,
    thinking_sec: 0,
  }),
});
assert.equal(
  window.document.querySelector(".live-stream-card"),
  null,
  "Welcome/suggestion/Material-icon chrome must NEVER render in .live-stream-card"
);
// Live plain-text thinking headline + reasoning strip
sendMsg({
  type: "busyProgress",
  stage: "stream_delta",
  detail: JSON.stringify({
    text: "",
    thinking_chars: 95,
    thinking_sec: 8,
    thinking_text: "Checking server.py security boundaries.\nWill probe GET /api/analyze for path traversal.",
  }),
});
const thinkStrip = window.document.querySelector(".live-thought-strip");
assert.ok(thinkStrip && thinkStrip.classList.contains("show"), "Expected live thought strip visible while thinking");
assert.ok(
  window.document.querySelector(".live-acc-hdr")?.textContent.includes("Checking server.py") ||
    window.document.querySelector(".live-thought-head")?.textContent.includes("Checking server.py") ||
    window.document.querySelector(".live-thought-head")?.textContent.includes("path traversal"),
  "Expected live thinking headline extracted even without **bold** markers"
);
// Structured Turn block + expandable script preview + turn completion ✓
sendMsg({
  type: "busyProgress",
  stage: "tool_activity",
  detail: JSON.stringify({
    turn: 1,
    phase: "running",
    summary: "Đọc OVERVIEW.md, server.py & chạy 1 lệnh/script kiểm tra",
    thought_sec: 10,
    thought_preview: "Reading OVERVIEW.md and running security probes on port 8765.",
    items: [
      { kind: "read", label: "Analyzed OVERVIEW.md", file: "OVERVIEW.md", line: 1 },
      { kind: "cmd", label: "Ran python · HTTP, anti-mock & security probes", detail: "import urllib.request\n# probe 8765" },
    ],
  }),
});
assert.ok(window.document.querySelector(".turn-hdr")?.textContent.includes("Turn 1 · Đọc OVERVIEW.md"), "Expected Turn 1 narration header");
assert.ok(window.document.querySelector(".cmd-detail-body")?.textContent.includes("urllib.request"), "Expected expandable script preview body");
sendMsg({
  type: "busyProgress",
  stage: "tool_turn_done",
  detail: JSON.stringify({
    turn: 1,
    tool_count: 2,
    elapsed_ms: 1420,
    summary: "Đọc OVERVIEW.md, server.py & chạy 1 lệnh/script kiểm tra",
    next_model: "Neon (High)",
  }),
});
assert.ok(window.document.querySelector(".turn-hdr.done .turn-check")?.textContent === "✓", "Expected Turn 1 spinner flipped to ✓");
assert.ok(window.document.querySelector(".turn-hdr.done .turn-meta")?.textContent === "1.4s", "Expected Turn 1 elapsed duration");
assert.ok(window.document.querySelector(".live-acc-hdr")?.textContent.includes("Neon (High)"), "Expected live header transitioning to Neon (High)");

// Test P (v4.0.0): Honest Task Plan Finalization — NEVER falsely tick untouched pending steps green ✓ on early exit!
sendMsg({
  type: "busyProgress",
  stage: "plan_update",
  detail: JSON.stringify([
    { status: "done", title: "Phase 0: Audit" },
    { status: "in_progress", title: "Phase 1: Build" },
    { status: "pending", title: "Phase 2: Report" },
  ]),
});
sendMsg({
  type: "assistantResult",
  elapsedSec: 12,
  markdown: "Partial stop",
  completed: [{ job_id: "j_partial", status: "COMPLETED" }],
  failed: [],
});
const lastPlanBox = Array.from(window.document.querySelectorAll(".plan-card")).pop();
assert.ok(lastPlanBox, "Expected finalized Task Plan box visible");
assert.equal(
  lastPlanBox.querySelectorAll(".plan-step.done").length,
  1,
  "Only genuinely completed steps (1/3) must be marked done; untouched pending steps must NOT be falsely checked ✓"
);
assert.equal(
  lastPlanBox.querySelectorAll(".plan-step.pending").length,
  2,
  "Incomplete/pending steps must remain pending ○ instead of spinning or falsely turning green ✓"
);

// When 0 pending steps remain and final step is in_progress, finalizing cleanly checks off that final step ✓
sendMsg({ type: "busyStart", label: "Working…" });
sendMsg({
  type: "busyProgress",
  stage: "plan_update",
  detail: JSON.stringify([
    { status: "done", title: "Step 1" },
    { status: "in_progress", title: "Step 2" },
  ]),
});
sendMsg({
  type: "assistantResult",
  elapsedSec: 5,
  markdown: "All done",
  completed: [{ job_id: "j_all", status: "COMPLETED" }],
  failed: [],
});
const fullPlanBox = Array.from(window.document.querySelectorAll(".plan-card")).pop();
assert.equal(
  fullPlanBox.querySelectorAll(".plan-step.done").length,
  2,
  "When 0 pending steps remain, final active step should cleanly transition to ✓ done"
);

// Test U (v4.0.0 Mức 1 Multi-Task Parallel Threads Bar + ⚡ Parallel Send + Max Concurrent setting)
postedMessages.length = 0;
sendMsg({
  type: "sidebarThreads",
  activeId: "th_1",
  runningCount: 2,
  maxConcurrent: 4,
  threads: [
    { id: "th_1", title: "WireForge Build", status: "running", msgCount: 2 },
    { id: "th_2", title: "Docs Refactor", status: "running", msgCount: 1 },
  ],
});
const taskTabsBar = window.document.getElementById("taskTabsBar");
assert.ok(taskTabsBar && taskTabsBar.classList.contains("show"), "Expected #taskTabsBar visible with 2 running threads");
assert.equal(taskTabsBar.querySelectorAll(".task-tab").length, 2, "Expected 2 parallel thread tabs rendered");
assert.ok(taskTabsBar.textContent.includes("2/4 running"), `Expected running/cap badge in taskTabsBar, got: ${taskTabsBar.textContent}`);
taskTabsBar.querySelectorAll(".task-tab")[1].click();
assert.ok(
  postedMessages.some((m) => m.type === "switchThread" && m.threadId === "th_2"),
  "Clicking inactive task tab must post switchThread"
);
sendMsg({ type: "busyStart", label: "Working on Thread 1…" });
promptEl.value = "Launch parallel audit";
promptEl.dispatchEvent(new window.Event("input"));
const parallelSendBtn = window.document.getElementById("parallelSendBtn");
assert.ok(parallelSendBtn && parallelSendBtn.classList.contains("show"), "Expected ⚡ Parallel button visible while busy with draft");
parallelSendBtn.click();
assert.ok(
  postedMessages.some((m) => m.type === "sendParallelPrompt" && m.text === "Launch parallel audit"),
  "Clicking ⚡ Parallel must post sendParallelPrompt"
);
const cfgMaxConc = window.document.getElementById("cfgMaxConcurrent");
assert.ok(cfgMaxConc, "Expected #cfgMaxConcurrent selector in Settings modal");

assert.equal(uncaughtErrors.length, 0, `Uncaught Webview errors: ${uncaughtErrors.map(String).join("; ")}`);
console.log(`PASS: Tier-2 VS Code Webview Headless DOM + Node Host Suite (inline script ${inlineScript.length} bytes, 21/21 assertions OK, 0 runtime errors)`);
process.exit(0);
