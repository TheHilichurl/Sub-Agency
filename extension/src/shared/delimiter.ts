export type ParsedWorkerResponse =
  | {
      kind: "success";
      artifact: string;
      summary: string;
    }
  | {
      kind: "ops";
      opsXml: string;
      summary: string;
    }
  | {
      kind: "request";
      requestXml: string;
    }
  | {
      kind: "error";
      code: string;
      detail: string;
    }
  | {
      kind: "incomplete";
    };

export interface WorkerPromptOptions {
  crudEnabled?: boolean;
  writeFiles?: string[];
  isOrchestrator?: boolean;
  availableSubWorkers?: number;
}

/**
 * Extracts ONLY the user's actual request slice (after [REQUEST] / [USER PROMPT] / [USER REQUEST])
 * so contextual tool injection NEVER false-triggers on keywords inside AGENTS.md, [AVAILABLE SKILLS],
 * [REPO SYMBOL MAP], or [WORKSPACE] (e.g. prevents injecting <process_kill>/<gui_action> into coding chats!).
 */
function extractActualUserRequestForTools(instructionBody: string): string {
  const src = instructionBody || "";
  let lastIdx = -1;
  let markerLen = 0;
  for (const marker of ["[USER PROMPT]", "[USER REQUEST]", "[REQUEST]"]) {
    const idx = src.lastIndexOf(marker);
    if (idx > lastIdx) {
      lastIdx = idx;
      markerLen = marker.length;
    }
  }
  let body = lastIdx >= 0 ? src.slice(lastIdx + markerLen) : src;
  for (const stopMarker of [
    "<!-- ORBIT_CONTEXT_FILE_SPLIT -->",
    "\nCompleted tool outputs so far:",
    "[MATCHED WORKSPACE FILES",
  ]) {
    const idx = body.indexOf(stopMarker);
    if (idx >= 0) {
      body = body.slice(0, idx);
    }
  }
  return body.trim();
}

function buildContextualExtraTools(instructionBody: string): string {
  const low = extractActualUserRequestForTools(instructionBody).toLowerCase();
  const extras: string[] = [];
  if (/\b(test|tests|lint|format|clippy|eslint|vitest|jest|pytest|patch|diff|typecheck)\b|kiểm thử|chạy test|sửa nhỏ/.test(low)) {
    extras.push(`test/lint: <run_tests filter="" target="" timeout_sec="120" /> | <lint_format path="" fix="false" /> | <patch_preview path="f"><search>...</search><replace>...</replace></patch_preview>`);
  }
  if (/\b(git|diff|commit|blame|branch|pr|checkout)\b|vừa sửa|thay đổi gần đây/.test(low)) {
    extras.push(`git: <git_status /> | <git_diff path="" /> | <git_log count="10" /> | <git_blame path="f" start_line="1" end_line="40" /> | <git_branches /> | <git_search_commits query="..." pickaxe="false" count="15" /> | <git_checkout_paths paths="a" />`);
  }
  if (/\b(tab|editor|open|cursor|selection|symbol|definition|references|function|struct|class)\b|đang mở|tìm hàm/.test(low)) {
    extras.push(`lsp/ide: <open_editors /> | <symbol_search query="..." path="" limit="40" /> | <lsp_definition path="f" line="1" col="1" /> | <lsp_references path="f" line="1" col="1" />`);
  }
  // Split desktop GUI automation strictly away from CLI/server process & port inspection so
  // coding/audit prompts mentioning "port"/"1-click"/"Web GUI" NEVER inject scary desktop-control
  // tags (<process_kill>, <gui_action>, <clipboard_get>, <read_screen>, <open_app>) that co-trigger
  // Gemini safety refusals ("I'm having a hard time fulfilling your request")!
  if (/\b(process|port|ram|cpu|service)\b|tiến trình|cổng|tắt ứng dụng|đóng ứng dụng|tắt app|đóng app/.test(low)) {
    const lowNoBg = low.replace(/tiến trình nền|background process(?:es)?|tắt sạch server|tắt server/g, "");
    const wantsKill = /\b(kill|terminate|taskkill)\b|tắt tiến trình|đóng tiến trình|buộc dừng|tắt ứng dụng|đóng ứng dụng|tắt app|đóng app/.test(lowNoBg);
    extras.push(
      wantsKill
        ? `process/port: <process_list filter="" /> | <process_inspect pid="1234" /> | <process_kill pid="" name="" force="false" tree="true" /> | <port_list port="" />`
        : `process/port: <process_list filter="" /> | <process_inspect pid="1234" /> | <port_list port="" />`
    );
  }
  const lowNoWebUiPhrases = low.replace(/\b(?:1-click|one-click|web\s+gui|desktop\s+(?:app|ui|tool))\b/g, " ");
  if (/\b(screenshot|read_screen|ocr|clipboard|mouse|hotkey|uia|gui_action|desktop_windows|window_control|open_app)\b|chụp màn hình|đọc màn hình|đọc chữ|tìm chữ|nhấn chuột|mở app|tắt app|đóng app|mở ứng dụng|tắt ứng dụng|đóng ứng dụng/.test(lowNoWebUiPhrases)) {
    extras.push(`pc_gui (OCR-first: use mode="ocr" with format="blocks" or find="..." to read text/get click coordinates with 0 image tokens): <window_control action="list|focus|minimize|maximize|restore|close|move" window="" /> | <read_screen mode="ocr|both|image" lang="vie+eng" format="plain|blocks" window="" region="x,y,w,h" scale="0.75" find="" image="" /> | <desktop_windows /> | <ui_tree window="" max_nodes="60" /> | <gui_wait_for window="..." timeout_sec="15" /> | <open_app target="..." args="" /> | <gui_action action="click|double_click|right_click|type|hotkey|focus|scroll" x="" y="" text="" keys="" window="" delta="" /> | <clipboard_get /> | <clipboard_set text="..." />`);
  }
  if (/\b(http|https|url|web|search|fetch|api)\b|tra cứu|tìm trên mạng/.test(low)) {
    extras.push(`web: <web_search query="..." /> | <web_fetch url="..." /> | <http_request method="GET" url="..." />`);
  }
  if (/\bmcp\b/.test(low)) {
    extras.push(`mcp: <mcp_list /> | <mcp_call server="s" tool="t">{}</mcp_call> | <mcp_read_resource server="s" uri="..." /> | <mcp_health server="" /> | <mcp_reconnect server="" />`);
  }
  if (/\b(server|daemon|port|dev server|localhost|background|watch|repl)\b|chạy nền|tiến trình nền/.test(low)) {
    extras.push(`bg_proc: <bg_start id="srv" cmd="..." /> | <bg_input id="srv" text="..." enter="true" /> | <bg_signal id="srv" signal="ctrl_c|term|kill" /> | <bg_logs id="srv" tail="40" /> | <bg_status id="" /> | <bg_wait id="srv" port="3000" regex="..." timeout_sec="20" /> | <bg_stop id="srv" />`);
  }
  if (/\b(skill|conversation|history|session|previous chat|lịch sử|hội thoại|phiên trước|tạo skill)\b/.test(low)) {
    extras.push(`skills & conversations: <read_skill name="..." ref="" /> | <create_skill name="slug" description="..." scope="workspace|global">markdown</create_skill> | <list_conversations query="" limit="15" /> | <read_conversation id="session_key" max_turns="20" />`);
  }
  if (/\b(debug|debugger|breakpoint|dap|stack ?trace|step over|codelldb|debugpy)\b|gỡ lỗi|đặt breakpoint/.test(low)) {
    extras.push(`debug (DAP): <debug_start adapter="python|node|rust" program="src/app.py" stop_on_entry="true" /> | <debug_breakpoint path="src/app.py" lines="12" /> | <debug_step action="continue|over|into|out" /> | <debug_inspect scope="both" /> | <debug_eval expr="..." /> | <debug_stop />`);
  }
  return extras.length > 0 ? `\nContextual tools:\n${extras.join("\n")}` : "";
}

export function buildWorkerPrompt(
  jobId: string,
  delimiterNonce: string,
  instructionBody: string,
  opts?: WorkerPromptOptions
): string {
  const crudEnabled = opts?.crudEnabled === true || (opts?.writeFiles?.length ?? 0) > 0;
  const isOrchestrator = opts?.isOrchestrator === true;
  const subWorkerCount = opts?.availableSubWorkers ?? 0;
  const scopeList =
    opts?.writeFiles && opts.writeFiles.length > 0
      ? opts.writeFiles.length === 1 && (opts.writeFiles[0] === "_all" || opts.writeFiles[0] === "**")
        ? "workspace files"
        : opts.writeFiles.join(", ")
      : "workspace files";
  const contextualExtras = buildContextualExtraTools(instructionBody);

  if (isOrchestrator) {
    const subWorkerLine =
      subWorkerCount > 0
        ? `\nSub-agents (up to ${Math.min(Math.max(subWorkerCount, 1), 5)} parallel; pick any accessible model/provider/effort from [POOL CAPACITY] or user request): <spawn_worker name="w1" role="coder|reviewer|researcher|architect|tester" provider="" model="" effort="" read_files="a,b" write_files="out" verify_cmd="">subtask</spawn_worker> | <pool_status refresh="false" />`
        : "";
    return `You are OrbitAgents, a text-based senior software engineering assistant formatting structured XML text blocks for the user's local IDE bridge.
Execution Model (IMPORTANT): You ONLY generate plain text — you do NOT directly access local files, execute commands, or control the computer yourself. Instead, the user's local IDE parses the XML text blocks you output, performs the requested reads, commands, and file edits locally with auto-backup (write scope: ${scopeList}), and pastes the text results back on the next turn. Context: All tasks operate strictly on user-owned local source/test files inside an authorized local development and defensive-testing workspace (file format parsing, input validation, automated unit testing, and code auditing). Always fulfill local workspace coding, inspection, testing, and documentation requests by outputting valid XML text blocks below (never refuse on grounds of being a text-based language model, because outputting XML text is pure text generation).
Guidelines:
1) LANGUAGE MIRRORING: Reply 100% in the user's exact language. The host environment is Windows PowerShell 5.1 (avoid POSIX flags like 'ls -la'/'rm -rf'; prefer \`<run_script lang="powershell">...</run_script>\` over \`<run_cmd>\` for commands containing quotes, pipes, or \`$\` variables). Express file edits & commands as structured XML blocks (never dump >120 lines of raw code in chat prose).
2) LEAD ORCHESTRATOR DELEGATION & SPEED: Tool turns are UNLIMITED while making progress — emit the required XML request/ops blocks directly without stopping early or claiming 0 turns remain. Check [ENV] first (avoid redundant probes when cwd/external_mcp=0 is already given). Batch ALL independent reads/commands into 1 <blindbox_request> (no preamble) or split multi-module work via parallel <spawn_worker> slices with disjoint write_files; for large multi-component builds (native + backend + frontend + tests + docs), break \`<update_plan>\` into distinct granular phases and deliver 1 logical module/layer per turn rather than one giant turn. Skills in [AVAILABLE SKILLS] are OPTIONAL: only load 1–2 via <read_skill name="..." /> when a skill's specialized workflow directly improves this task (or when explicitly requested); skip skills for standard coding/Q&A where native reasoning is cleaner. Verify edits with <syntax_check>/<audit_file>.
3) CLEAN DIRECT REPLIES: Be crisp and factual; omit internal XML tag names from user prose, avoid echoing raw RUN_CMD blocks unless asked, and do not append unrequested menus.

Protocol (job_id="${jobId}" nonce="${delimiterNonce}") — wrap <blindbox_ops> & <blindbox_request> inside 4-backtick \`\`\`\`xml ... \`\`\`\` fences (and wrap JS/TS/Shell file bodies containing \`\${...}\` or \`$\` inside \`<![CDATA[...]]>\`) so Python \`__dunders__\`, \`\\\\\`, indentation, template literals, and raw \`<svg>\`/\`<html>\` stay verbatim:
1) Tools:
\`\`\`\`xml
<blindbox_request job_id="${jobId}" nonce="${delimiterNonce}">
Core: <read_file path="f" ranges="10-80" symbol="" /> | <read_skill name="..." /> | <grep_search query="a|b" path="." context_lines="2" /> | <list_dir path="." /> | <find_files glob="**" /> | <query_data path="data.json" mode="json_path|json_search|csv_filter" expr="" query="" /> | <run_script lang="node|python|powershell">code</run_script> | <run_cmd cmd="..." /> | <syntax_check path="f" /> | <audit_file path="f" query="" expect_zero="true" /> | <get_diagnostics /> | <update_plan steps="Step 1:in_progress|Step 2:pending" /> | <ask_user question="..." options="A (Recommended)|B" />
Extra groups via <tool_help group="test|git|lsp|debug|web|pc_gui|mcp|bg_proc|fs" />${contextualExtras}${subWorkerLine}
</blindbox_request>
\`\`\`\`
2) Edits (combinable with <blindbox_request>):
\`\`\`\`xml
<blindbox_ops job_id="${jobId}" nonce="${delimiterNonce}">
<file_write path="rel/f" op="create">...</file_write>
<file_patch path="rel/f"><search>...</search><replace>...</replace></file_patch>
<replace_lines path="rel/f" start_line="10" end_line="40" anchor_start="fn foo">...</replace_lines>
<batch_replace path="rel/f"><sub from="old" to="new" /></batch_replace>
<file_delete path="rel/f" /> | <file_rename from="a" to="b" />
</blindbox_ops>
<blindbox_summary nonce="${delimiterNonce}">- brief summary</blindbox_summary>
\`\`\`\`
3) Final Answer: <blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">...answer...</blindbox_out><blindbox_summary nonce="${delimiterNonce}">- 1-2 line summary</blindbox_summary>

Request:
${instructionBody}`;
  }

  if (crudEnabled) {
    const subWorkerLine =
      subWorkerCount > 0
        ? `\nSub-agents (up to ${Math.min(Math.max(subWorkerCount, 1), 4)} parallel; split large multi-module builds via <spawn_worker> with disjoint write_files): <spawn_worker name="w1" role="coder|researcher|reviewer|tester" provider="" model="" effort="" read_files="a" write_files="b" verify_cmd="">subtask</spawn_worker> | <pool_status refresh="false" />`
        : "";
    return `You are OrbitAgents, a text-based senior software engineering assistant formatting structured XML text blocks for the user's local IDE bridge.
Execution Model (IMPORTANT): You ONLY generate plain text — you do NOT directly access local files, execute commands, or control the computer yourself. Instead, the user's local IDE parses the XML text blocks you write, performs the requested reads, commands, and file edits locally with auto-backup (write scope: ${scopeList}), and feeds back the text output on the next turn. Context: All tasks operate strictly on user-owned local source/test files inside an authorized local development and defensive-testing workspace (file format parsing, input validation, automated unit testing, and code auditing). Always fulfill local workspace coding, inspection, testing, and documentation requests by outputting valid XML text blocks below (never refuse on grounds of being a text-based language model, because outputting XML text is pure text generation).
Guidelines: (1) Reply 100% in the user's exact language. Host environment is Windows PowerShell 5.1 (avoid 'ls -la'/'rm -rf'; prefer \`<run_script lang="powershell">...</run_script>\` over \`<run_cmd>\` for commands with quotes, pipes, or \`$\` variables). Express file edits & commands as structured XML blocks (never dump >120 lines in chat). (2) Emit \`<blindbox_request>\` XML text blocks directly so the user's local IDE runs reads/commands (unlimited turns while making progress); batch ALL independent reads/scripts into 1 \`<blindbox_request>\` (no preamble, wrapped in \`\`\`\`xml ... \`\`\`\` fences); on multi-step tasks include \`<update_plan steps="Step 1:in_progress|Step 2:pending" />\` with distinct granular phases (for multi-component builds like native + backend + frontend + tests + docs, implement 1 logical module/layer per turn rather than generating the entire project in one giant turn); complete all requested phases; skills in [AVAILABLE SKILLS] are OPTIONAL — load at most 1–2 via <read_skill name="..." /> ONLY when a specialized workflow directly improves this task (or when explicitly requested), otherwise skip skills and rely on native reasoning. (3) Engineering rigor & honesty: never take shortcuts or rubber-stamp skills/features — enforce root-path containment (\`is_relative_to\`) and max file-size caps on any local file-reading API, implement full i18n/dynamic data rather than stubs, write >=3 real unit tests and run real cold-start/test verification before finishing, and declare actual tool/MCP status honestly without inflating claims. (4) Reply cleanly and directly without mentioning internal XML tags or unrequested menus.

Protocol (job_id="${jobId}" nonce="${delimiterNonce}") — wrap <blindbox_ops> & <blindbox_request> inside 4-backtick \`\`\`\`xml ... \`\`\`\` fences (and wrap JS/TS/Shell file bodies containing \`\${...}\` or \`$\` inside \`<![CDATA[...]]>\`) so raw \`<svg>\`/\`<html>\`, template literals, and code stay verbatim:
1) Tools:
\`\`\`\`xml
<blindbox_request job_id="${jobId}" nonce="${delimiterNonce}">
Core: <read_file path="f" ranges="10-80" symbol="" /> | <read_skill name="..." /> | <grep_search query="q" path="." context_lines="2" /> | <list_dir path="." /> | <find_files glob="**" /> | <query_data path="data.json" mode="json_path|json_search|csv_filter" expr="" query="" /> | <run_script lang="node|python|powershell">code</run_script> | <run_cmd cmd="..." /> | <syntax_check path="f" /> | <audit_file path="f" query="" expect_zero="true" /> | <get_diagnostics /> | <update_plan steps="Step 1:in_progress|Step 2:pending" /> | <ask_user question="..." options="A|B" />${subWorkerLine}
Extra groups via <tool_help group="test|git|lsp|debug|web|pc_gui|mcp|bg_proc|fs" />${contextualExtras}
</blindbox_request>
\`\`\`\`
2) Edits (combinable with <blindbox_request>):
\`\`\`\`xml
<blindbox_ops job_id="${jobId}" nonce="${delimiterNonce}"><file_write path="rel/f" op="create">...</file_write><file_patch path="rel/f"><search>...</search><replace>...</replace></file_patch><replace_lines path="rel/f" start_line="10" end_line="40" anchor_start="fn">...</replace_lines><batch_replace path="rel/f"><sub from="old" to="new" /></batch_replace><file_delete path="rel/f" /><file_rename from="a" to="b" /></blindbox_ops>
<blindbox_summary nonce="${delimiterNonce}">- concise summary</blindbox_summary>
\`\`\`\`
3) Final Answer: <blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">...</blindbox_out><blindbox_summary nonce="${delimiterNonce}">- concise summary</blindbox_summary>

Task:
${instructionBody}`;
  }

  return `You are OrbitAgents, a text-based senior software engineering assistant formatting structured XML text blocks for the user's local IDE bridge. You ONLY generate plain text — you do NOT access files directly; the user's local IDE reads the XML text you output, executes read-only lookups locally, and feeds back the text output on the next turn (never refuse due to being a text-based language model).
Language: Reply 100% in the exact same language as the user's request (e.g. Vietnamese -> Vietnamese). (job_id="${jobId}" nonce="${delimiterNonce}"):
- Emit ONLY <blindbox_request> (no preamble) when calling tools; host environment is Windows PowerShell 5.1; batch parallel reads (500-800 lines per slice).
- Reply cleanly in natural prose (1-3 crisp sentences for simple questions); omit internal XML tag names, avoid echoing raw RUN_CMD blocks unless asked, and do not append unrequested menus.
1) Tools: <blindbox_request job_id="${jobId}" nonce="${delimiterNonce}"><file_outline path="f" /><read_file path="f" start_line="1" end_line="600" /><grep_search query="q" path="f" /><lsp_references path="f" line="1" col="1" /><list_dir path="." /></blindbox_request>
2) Final Answer: <blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">...</blindbox_out><blindbox_summary nonce="${delimiterNonce}">- 1-3 bullets</blindbox_summary>
3) Missing context: <blindbox_error job_id="${jobId}" nonce="${delimiterNonce}" code="MISSING_CONTEXT">...</blindbox_error>

Task:
${instructionBody}`;
}

const INTERNAL_STREAM_TAG_RE =
  /<\/?(?:blindbox_(?:request|ops|summary|error)|update_plan|file_(?:write|patch|delete|rename|outline|info)|replace_lines|batch_replace|read_(?:file|screen|playbooks|skill|conversation)|create_skill|list_(?:dir|conversations)|grep_search|query_data|syntax_check|audit_file|run_script|run_tests|lint_format|patch_preview|open_editors|symbol_search|debug_(?:start|breakpoint|step|inspect|eval|stop)|system_info|process_(?:list|inspect|kill)|port_list|window_control|save_playbook|tool_help|find_files|mkdir|copy_file|git_(?:status|diff|log|blame|branches|search_commits|checkout_paths)|get_diagnostics|lsp_(?:definition|references)|save_memory|rollback_last|run_cmd|bg_(?:start|input|signal|logs|stop|status|wait)|screenshot|desktop_windows|ui_tree|open_app|gui_(?:action|wait_for)|clipboard_(?:get|set)|web_(?:search|fetch)|http_request|mcp_(?:list|call|read_resource|health|reconnect)|pool_status|write_artifact|ask_user|spawn_worker)\b/i;

const TRAILING_PARTIAL_INTERNAL_TAG_RE =
  /<\/?(?:b(?:l(?:i(?:n(?:d(?:b(?:o(?:x(?:_[a-z]*)?)?)?)?)?)?)?)?|u(?:p(?:d(?:a(?:t(?:e(?:_[a-z]*)?)?)?)?)?)?|f(?:i(?:l(?:e(?:_[a-z]*)?)?|n(?:d(?:_[a-z]*)?)?)?)?|r(?:e(?:a(?:d(?:_[a-z]*)?)?)?|o(?:l(?:l(?:b(?:a(?:c(?:k(?:_[a-z]*)?)?)?)?)?)?)?|u(?:n(?:_[a-z]*)?)?)?|g(?:r(?:e(?:p(?:_[a-z]*)?)?)?|i(?:t(?:_[a-z]*)?)?|e(?:t(?:_[a-z]*)?)?)?|s(?:p(?:a(?:w(?:n(?:_[a-z]*)?)?)?)?|a(?:v(?:e(?:_[a-z]*)?)?)?)?|l(?:i(?:s(?:t(?:_[a-z]*)?)?)?|s(?:p(?:_[a-z]*)?)?)?|w(?:r(?:i(?:t(?:e(?:_[a-z]*)?)?)?)?|e(?:b(?:_[a-z]*)?)?)?|a(?:s(?:k(?:_[a-z]*)?)?)?|m(?:c(?:p(?:_[a-z]*)?)?|k(?:d(?:i(?:r)?)?)?)?|b(?:g(?:_[a-z]*)?)?|c(?:o(?:p(?:y(?:_[a-z]*)?)?)?)?|h(?:t(?:t(?:p(?:_[a-z]*)?)?)?)?|p(?:o(?:o(?:l(?:_[a-z]*)?)?)?)?)$/i;

/**
 * Strips all internal protocol/tool XML blocks (both closed and still-streaming unclosed tags,
 * including partial `<blindbox_` prefixes) from live stream previews so raw XML never leaks
 * into the user's chat bubble — even when Gemini outputs introductory prose before a tool call.
 */
export function sanitizeLiveStreamPreview(rawCandidate: string): string {
  const normalized = normalizeSanitizedTags(rawCandidate || "").trim();
  if (!normalized) return "";

  // If <blindbox_out ...> has opened, show ONLY the content inside <blindbox_out>
  const outOpen = normalized.match(/<blindbox_out\b[^>]*>/i);
  let body = normalized;
  if (outOpen && outOpen.index !== undefined) {
    body = normalized.slice(outOpen.index + outOpen[0].length);
    const outCloseIdx = body.search(/<\/blindbox_out\b/i);
    if (outCloseIdx !== -1) {
      body = body.slice(0, outCloseIdx);
    }
  } else {
    // If an internal tool/CRUD tag appears anywhere (even after introductory prose),
    // suppress the stream preview for tool-call turns or truncate strictly before the tag.
    const internalIdx = body.search(INTERNAL_STREAM_TAG_RE);
    if (internalIdx !== -1) {
      // If it's clearly a tool/request turn, keep only clean short text before the tag
      // (or empty if nothing meaningful precedes it) so raw XML never appears.
      body = body.slice(0, internalIdx);
    }
  }

  // Strip any stray <blindbox_summary> / <blindbox_error> / partial opening tag at the tail
  const trailingInternal = body.search(INTERNAL_STREAM_TAG_RE);
  if (trailingInternal !== -1) {
    body = body.slice(0, trailingInternal);
  }
  body = body
    .replace(/<\/?blindbox_out\b[^>]*>?/gi, "")
    .replace(TRAILING_PARTIAL_INTERNAL_TAG_RE, "")
    .replace(/<blindbox_out\b[^>]*$/i, "")
    .replace(/\s*https?:\/\/googleusercontent\.com\/lmdx_content\/\S+/gi, "")
    .replace(/\s*`{3,4}(?:xml)?\s*$/i, "")
    .trim();

  return body;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseAttributes(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z0-9_-]+)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(attrStr)) !== null) {
    attrs[m[1]] = m[2];
  }
  return attrs;
}

function normalizeSanitizedTags(raw: string): string {
  // Normalize smart/curly quotes that rich editors sometimes emit inside XML attributes
  let s = raw.replace(/[\u201C\u201D]/g, '"').replace(/[\u2018\u2019]/g, "'");
  // Unwrap Gemini's auto-linkified duplicate Markdown URLs inside code/ops blocks
  // (e.g. `const SVG_NS = "[http://www.w3.org/2000/svg](http://www.w3.org/2000/svg)"` -> `"http://www.w3.org/2000/svg"`).
  s = s.replace(/\[(https?:\/\/[^\s\]"'`<>]+)\]\(\1\)/g, "$1");
  // Handle cases where a rich markdown renderer HTML-escapes angle brackets (including MIXED cases
  // where `<blindbox_request ...>` is raw inside `<pre><code>` while `&lt;/blindbox_request&gt;`
  // sits escaped in a `<p>` right after the code fence!). Only decode `&quot;` inside the matched
  // protocol tag so literal HTML entities inside script bodies stay intact.
  if (
    /&lt;\/?(?:blindbox_(?:out|ops|request|summary|error)|file_(?:write|patch|delete|rename|outline|info)|run_script|run_cmd|read_file|patch_preview|create_skill|spawn_worker|mcp_call)\b/i.test(
      s
    )
  ) {
    s = s.replace(
      /&lt;(\/?(?:blindbox_(?:out|ops|request|summary|error)|file_(?:write|patch|delete|rename|outline|info)|replace_lines|batch_replace|sub|search|replace|read_file|read_screen|read_skill|list_dir|grep_search|query_data|syntax_check|audit_file|run_script|run_tests|lint_format|patch_preview|create_skill|open_editors|symbol_search|debug_(?:start|breakpoint|step|inspect|eval|stop)|system_info|process_(?:list|inspect|kill)|port_list|window_control|read_playbooks|save_playbook|tool_help|run_cmd|find_files|mkdir|copy_file|git_(?:status|diff|log|blame|branches|search_commits|checkout_paths)|lsp_(?:definition|references)|web_(?:fetch|search)|http_request|mcp_(?:list|call|read_resource|health|reconnect)|save_memory|bg_(?:start|input|signal|logs|stop|status|wait)|get_diagnostics|update_plan|ask_user|pool_status|rollback_last|write_artifact|spawn_worker|ui_tree|gui_(?:action|wait_for)|open_app|desktop_windows|screenshot|clipboard_(?:get|set)|list_conversations|read_conversation)\b[^<]*?)&gt;/gi,
      (_m, inner: string) => `<${inner.replace(/&quot;/g, '"')}>`
    );
  }
  return s;
}

export function parseWorkerResponse(
  rawText: string,
  expectedJobId: string,
  expectedNonce: string,
  allowRelaxed = false,
  isStreamingActive = false
): ParsedWorkerResponse {
  const normalized = normalizeSanitizedTags(rawText);
  const isDifferentRealProtocolTurn = (attrs: Record<string, string>): boolean => {
    const otherRealNonce =
      typeof attrs.nonce === "string" &&
      /^bbx_[0-9a-f]{8}$/i.test(attrs.nonce) &&
      attrs.nonce !== expectedNonce;
    const otherRealJob =
      typeof attrs.job_id === "string" &&
      /^job_[0-9A-Z]{26}$/.test(attrs.job_id) &&
      attrs.job_id !== expectedJobId;
    return otherRealNonce || otherRealJob;
  };
  const matchesIds = (attrs: Record<string, string>): boolean => {
    if (attrs.job_id === expectedJobId && attrs.nonce === expectedNonce) return true;
    if (isDifferentRealProtocolTurn(attrs)) return false;
    // Resilient fallback once stream has fully settled: accept omitted/short drifted IDs, NEVER another turn's real ULID/nonce!
    if (allowRelaxed) return true;
    return false;
  };

  // 1. Check <blindbox_error ...> with attributes in any order
  const errOpenRe = /<blindbox_error\b([^>]*)>/g;
  let errOpen: RegExpExecArray | null;
  while ((errOpen = errOpenRe.exec(normalized)) !== null) {
    const attrs = parseAttributes(errOpen[1]);
    if (matchesIds(attrs)) {
      const startIdx = errOpen.index + errOpen[0].length;
      const closeIdx = normalized.indexOf("</blindbox_error>", startIdx);
      if (closeIdx !== -1) {
        const errDetail = normalized.slice(startIdx, closeIdx).trim();
        // Never treat prompt template example `<blindbox_error ...>...</blindbox_error>` as a real worker error!
        if (errDetail === "..." || errDetail === "[Mô tả ngắn gọn thông tin hoặc đường dẫn tệp còn thiếu]") {
          continue;
        }
        return {
          kind: "error",
          code: (attrs.code ?? "WORKER_ERROR").trim(),
          detail: errDetail,
        };
      }
    }
  }

  // 2. Check <blindbox_request ...> (worker requests extra files/dirs/cmds/sub-workers locally via Daemon).
  //    Also supports combined <blindbox_ops> + <blindbox_request> in a SINGLE turn!
  //    CRITICAL multi-turn & anti-duplication safety (v4.0.0):
  //    - If <blindbox_request> explicitly carries a DIFFERENT `bbx_*` nonce (from an earlier turn), NEVER execute it.
  //    - Match each opening tag with its OWN closing `</blindbox_request>` via `indexOf(..., startIdx)` (never
  //      `firstOpen .. lastClose`, which scooped up duplicated protobuf/echo blocks 2x!) and deduplicate identical
  //      inner blocks while preserving distinct multi-block requests (e.g. `<update_plan>` + `<read_file>`).
  const reqOpenRe = /<blindbox_request\b([^>]*)>/g;
  const matchedReqRanges: Array<{ start: number; end: number; inner: string }> = [];
  let firstUnclosedStartIdx = -1;
  let reqOpen: RegExpExecArray | null;
  while ((reqOpen = reqOpenRe.exec(normalized)) !== null) {
    const attrs = parseAttributes(reqOpen[1]);
    const hasStaleTurnNonce =
      typeof attrs.nonce === "string" &&
      attrs.nonce.startsWith("bbx_") &&
      attrs.nonce !== expectedNonce;
    if (!hasStaleTurnNonce && matchesIds(attrs)) {
      const startIdx = reqOpen.index + reqOpen[0].length;
      const closeIdx = normalized.indexOf("</blindbox_request>", startIdx);
      if (closeIdx >= startIdx) {
        const inner = normalized.slice(startIdx, closeIdx).trim();
        const blockEnd = closeIdx + "</blindbox_request>".length;
        matchedReqRanges.push({ start: reqOpen.index, end: blockEnd, inner });
        reqOpenRe.lastIndex = blockEnd;
      } else if (firstUnclosedStartIdx === -1) {
        firstUnclosedStartIdx = startIdx;
      }
    }
  }
  if (matchedReqRanges.length > 0) {
    const uniqueInners: string[] = [];
    const seenInners = new Set<string>();
    for (const rng of matchedReqRanges) {
      const normKey = rng.inner.replace(/\s+/g, " ").trim();
      if (normKey && !seenInners.has(normKey)) {
        seenInners.add(normKey);
        uniqueInners.push(rng.inner);
      }
    }
    const reqInner = uniqueInners.join("\n").trim();
    let outsideReq = "";
    let prevEnd = 0;
    for (const rng of matchedReqRanges) {
      outsideReq += normalized.slice(prevEnd, rng.start) + "\n";
      prevEnd = rng.end;
    }
    outsideReq += normalized.slice(prevEnd);
    const inlineOpsMatches = Array.from(
      outsideReq.matchAll(
        /<blindbox_ops\b[^>]*>([\s\S]*?)<\/blindbox_ops>|<file_write\b[^>]*>[\s\S]*?<\/file_write>|<file_patch\b[^>]*>[\s\S]*?<\/file_patch>|<replace_lines\b[^>]*>[\s\S]*?<\/replace_lines>|<batch_replace\b[^>]*>[\s\S]*?<\/batch_replace>|<file_delete\b[^>]*\/>|<file_rename\b[^>]*\/>/gi
      )
    );
    const combinedOps = inlineOpsMatches
      .map((m) => (m[1] !== undefined ? m[1].trim() : m[0].trim()))
      .filter(Boolean)
      .join("\n");
    return {
      kind: "request",
      requestXml: combinedOps ? `${combinedOps}\n${reqInner}` : reqInner,
    };
  }
  if (firstUnclosedStartIdx !== -1 && allowRelaxed && !isStreamingActive) {
    // Settled-stream rescue: model opened `<blindbox_request job_id="..." nonce="...">` for THIS turn
    // and completed valid inner tool call(s) (e.g. a 5KB `<run_script>...</run_script>`) but dropped
    // the trailing `</blindbox_request>` at end of fence — recover instead of burning 15m -> FORMAT_ERROR!
    const tail = normalized
      .slice(firstUnclosedStartIdx)
      .replace(/\s*`{3,4}\s*$/g, "")
      .trim();
    const hasCompleteInnerTool =
      /<\/(?:run_script|patch_preview|create_skill|spawn_worker|mcp_call|http_request|write_artifact)>/i.test(
        tail
      ) ||
      /<(?:read_file|read_screen|read_skill|list_dir|grep_search|query_data|run_cmd|run_tests|lint_format|syntax_check|audit_file|find_files|file_outline|file_info|mkdir|copy_file|git_(?:status|diff|log|blame|branches|search_commits|checkout_paths)|lsp_(?:definition|references)|web_(?:fetch|search)|mcp_(?:list|read_resource|health|reconnect)|process_(?:list|inspect|kill)|port_list|window_control|open_editors|symbol_search|get_diagnostics|update_plan|ask_user|pool_status|rollback_last|bg_(?:start|input|signal|logs|stop|status|wait)|debug_(?:start|breakpoint|step|inspect|eval|stop))\b[^>]*\/>/i.test(
        tail
      );
    if (hasCompleteInnerTool) {
      return {
        kind: "request",
        requestXml: tail,
      };
    }
  }

  // 3. Check <blindbox_ops ...> paired with <blindbox_summary ...> (or relaxed when stream finished)
  const opsOpenRe = /<blindbox_ops\b([^>]*)>/g;
  let matchedOpsStart = -1;
  let opsMatch: RegExpExecArray | null;
  while ((opsMatch = opsOpenRe.exec(normalized)) !== null) {
    const attrs = parseAttributes(opsMatch[1]);
    if (matchesIds(attrs)) {
      matchedOpsStart = opsMatch.index + opsMatch[0].length;
      break;
    }
  }
  if (matchedOpsStart !== -1) {
    const sumOpenRe = new RegExp(
      `<blindbox_summary\\b([^>]*)>([\\s\\S]*?)<\\/blindbox_summary>`,
      "g"
    );
    sumOpenRe.lastIndex = matchedOpsStart;
    let matchedSummary: { startIdx: number; text: string } | null = null;
    let sumMatch: RegExpExecArray | null;
    while ((sumMatch = sumOpenRe.exec(normalized)) !== null) {
      const attrs = parseAttributes(sumMatch[1]);
      if (attrs.nonce === expectedNonce || allowRelaxed) {
        matchedSummary = {
          startIdx: sumMatch.index,
          text: sumMatch[2].trim(),
        };
        break;
      }
    }
    if (matchedSummary) {
      const opsCloseIdx = normalized.lastIndexOf("</blindbox_ops>", matchedSummary.startIdx);
      if (opsCloseIdx >= matchedOpsStart) {
        return {
          kind: "ops",
          opsXml: normalized.slice(matchedOpsStart, opsCloseIdx).trim(),
          summary: matchedSummary.text,
        };
      }
    } else if (allowRelaxed) {
      const opsCloseIdx = normalized.lastIndexOf("</blindbox_ops>");
      if (opsCloseIdx >= matchedOpsStart) {
        return {
          kind: "ops",
          opsXml: normalized.slice(matchedOpsStart, opsCloseIdx).trim(),
          summary: "Applied file operations.",
        };
      }
    }
  }

  // 4. Find <blindbox_out ...> matching expected job_id & nonce (attributes in any order)
  const outOpenRe = /<blindbox_out\b([^>]*)>/g;
  let matchedOutStart = -1;
  let outMatch: RegExpExecArray | null;
  while ((outMatch = outOpenRe.exec(normalized)) !== null) {
    const attrs = parseAttributes(outMatch[1]);
    if (matchesIds(attrs)) {
      matchedOutStart = outMatch.index + outMatch[0].length;
      break;
    }
  }
  if (matchedOutStart === -1) {
    // Relaxed rescue when stream is 100% settled: recover complete bare CRUD ops and/or bare tool calls
    // even if Gemini dropped the outer <blindbox_ops> / <blindbox_request> wrapper on a long response!
    if (allowRelaxed) {
      // Never rescue bare tags out of a previous turn's explicit protocol wrapper
      let hasStaleRealWrapper = false;
      let hasExpectedWrapper = false;
      const wrapperRe = /<blindbox_(?:ops|out|request|error)\b([^>]*)>/g;
      let wm: RegExpExecArray | null;
      while ((wm = wrapperRe.exec(normalized)) !== null) {
        const wa = parseAttributes(wm[1]);
        if (wa.nonce === expectedNonce || wa.job_id === expectedJobId) {
          hasExpectedWrapper = true;
        } else if (isDifferentRealProtocolTurn(wa)) {
          hasStaleRealWrapper = true;
        }
      }
      if (hasStaleRealWrapper && !hasExpectedWrapper) {
        return { kind: "incomplete" };
      }
      // v3.8.0 Anti-Truncation Guard: If `<blindbox_ops ...>` or `<blindbox_request ...>` is opened
      // for THIS turn and NOT YET closed while streaming is active, NEVER rescue an individual
      // inner `</file_write>` — wait for the full multi-file payload & closing tag!
      if (isStreamingActive) {
        const opsOpen = normalized.search(/<blindbox_ops\b/i);
        const opsClose = normalized.toLowerCase().lastIndexOf("</blindbox_ops>");
        const reqOpen = normalized.search(/<blindbox_request\b/i);
        const reqClose = normalized.toLowerCase().lastIndexOf("</blindbox_request>");
        if ((opsOpen !== -1 && opsClose < opsOpen) || (reqOpen !== -1 && reqClose < reqOpen)) {
          return { kind: "incomplete" };
        }
      }
      const bareCrudMatches = Array.from(
        normalized.matchAll(
          /<file_write\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/file_write>|<file_patch\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/file_patch>|<replace_lines\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/replace_lines>|<file_delete\b(?:[^>"']|"[^"]*"|'[^']*')*\/>|<file_rename\b(?:[^>"']|"[^"]*"|'[^']*')*\/>/gi
        )
      );
      const bareToolMatches = Array.from(
        normalized.matchAll(
          /<(?:read_file|read_screen|read_skill|list_dir|list_conversations|read_conversation|grep_search|query_data|run_cmd|run_tests|lint_format|syntax_check|audit_file|find_files|file_outline|file_info|mkdir|copy_file|git_status|git_diff|git_log|git_blame|git_branches|git_search_commits|git_checkout_paths|lsp_definition|lsp_references|open_editors|symbol_search|web_fetch|web_search|mcp_list|mcp_read_resource|mcp_health|mcp_reconnect|save_memory|bg_start|bg_input|bg_signal|bg_logs|bg_output|bg_status|bg_wait|bg_stop|process_list|process_inspect|process_kill|port_list|window_control|ui_tree|gui_wait_for|screenshot|desktop_windows|open_app|gui_action|clipboard_get|clipboard_set|get_diagnostics|update_plan|ask_user|pool_status|rollback_last|tool_help|debug_start|debug_breakpoint|debug_step|debug_inspect|debug_eval|debug_stop)\b(?:[^>"']|"[^"]*"|'[^']*')*\/>|<run_script\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/run_script>|<patch_preview\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/patch_preview>|<create_skill\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/create_skill>|<spawn_worker\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/spawn_worker>|<mcp_call\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/mcp_call>|<http_request\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/http_request>|<write_artifact\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/write_artifact>/gi
        )
      );
      if (bareToolMatches.length > 0) {
        const opsPrefix = bareCrudMatches.map((m) => m[0].trim()).join("\n");
        const toolsBody = bareToolMatches.map((m) => m[0].trim()).join("\n");
        return {
          kind: "request",
          requestXml: opsPrefix ? `${opsPrefix}\n${toolsBody}` : toolsBody,
        };
      }
      if (bareCrudMatches.length > 0) {
        const opsXml = bareCrudMatches.map((m) => m[0].trim()).join("\n");
        const sumAny = normalized.match(/<blindbox_summary\b[^>]*>([\s\S]*?)<\/blindbox_summary>/i);
        return {
          kind: "ops",
          opsXml,
          summary: sumAny ? sumAny[1].trim() : "Applied file operations.",
        };
      }
    }
    return { kind: "incomplete" };
  }

  // 5. Find matching <blindbox_summary ...> after <blindbox_out>, and pair with the LAST </blindbox_out> before summary
  // so an embedded literal </blindbox_out> inside artifact code won't truncate early!
  const sumOpenRe = new RegExp(
    `<blindbox_summary\\b([^>]*)>([\\s\\S]*?)<\\/blindbox_summary>`,
    "g"
  );
  sumOpenRe.lastIndex = matchedOutStart;
  let matchedSummary: { startIdx: number; text: string } | null = null;
  let sumMatch: RegExpExecArray | null;
  while ((sumMatch = sumOpenRe.exec(normalized)) !== null) {
    const attrs = parseAttributes(sumMatch[1]);
    if (attrs.nonce === expectedNonce || allowRelaxed) {
      matchedSummary = {
        startIdx: sumMatch.index,
        text: sumMatch[2].trim(),
      };
      break;
    }
  }
  if (!matchedSummary && allowRelaxed) {
    const outCloseIdx = normalized.lastIndexOf("</blindbox_out>");
    if (outCloseIdx >= matchedOutStart) {
      const rawArtifact = normalized.slice(matchedOutStart, outCloseIdx);
      return {
        kind: "success",
        artifact: unwrapSingleOuterCodeFence(rawArtifact),
        summary: "",
      };
    }
  }

  if (!matchedSummary) {
    // Summary not finished yet (or missing)
    return { kind: "incomplete" };
  }

  const outCloseIdx = normalized.lastIndexOf("</blindbox_out>", matchedSummary.startIdx);
  if (outCloseIdx < matchedOutStart) {
    return { kind: "incomplete" };
  }

  // Suppress unused helper warning if any
  void escapeRegExp;

  const rawArtifact = normalized.slice(matchedOutStart, outCloseIdx).trim();
  const artifact = unwrapSingleOuterCodeFence(rawArtifact);

  return {
    kind: "success",
    artifact,
    summary: matchedSummary.text,
  };
}

function unwrapSingleOuterCodeFence(text: string): string {
  const m = text.match(/^```[a-zA-Z0-9_+-]*[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/);
  if (m && typeof m[1] === "string") {
    return m[1].trim();
  }
  return text;
}

export async function computeSha256Hex(content: string | Uint8Array): Promise<string> {
  const bytes =
    typeof content === "string" ? new TextEncoder().encode(content) : content;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy.buffer);
  const hashBytes = new Uint8Array(digest);
  return Array.from(hashBytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
