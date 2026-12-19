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

function buildContextualExtraTools(instructionBody: string): string {
  const low = (instructionBody || "").toLowerCase();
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
  if (/\b(screenshot|read_screen|ocr|click|gui|window|desktop|clipboard|mouse|hotkey|uia|tree|region)\b|chụp màn hình|đọc màn hình|đọc chữ|tìm chữ|nhấn chuột|mở app/.test(low)) {
    extras.push(`pc_gui (OCR-first: use mode="ocr" with format="blocks" or find="..." to read text/get click coordinates with 0 image tokens; use mode="image" or "both" only when inspecting icons/layout/visual bugs): <read_screen mode="ocr|both|image" lang="vie+eng" format="plain|blocks" window="" region="x,y,w,h" scale="0.75" find="" image="" /> | <screenshot window="" region="x,y,w,h" scale="0.5|1.0" mode="image|ocr|both" lang="vie+eng" format="plain|blocks" find="" image="" /> | <desktop_windows /> | <ui_tree window="" max_nodes="60" /> | <gui_wait_for window="..." timeout_sec="15" /> | <open_app target="..." args="" /> | <gui_action action="click|double_click|right_click|type|hotkey|focus|scroll" x="" y="" text="" keys="" window="" delta="" /> | <clipboard_get /> | <clipboard_set text="..." />`);
  }
  if (/\b(http|https|url|web|search|fetch|api)\b|tra cứu|tìm trên mạng/.test(low)) {
    extras.push(`web: <web_search query="..." /> | <web_fetch url="..." /> | <http_request method="GET" url="..." />`);
  }
  if (/\bmcp\b/.test(low)) {
    extras.push(`mcp: <mcp_list /> | <mcp_call server="s" tool="t">{}</mcp_call> | <mcp_read_resource server="s" uri="..." /> | <mcp_health server="" /> | <mcp_reconnect server="" />`);
  }
  if (/\b(server|daemon|port|dev server|localhost|background)\b/.test(low)) {
    extras.push(`bg_proc: <bg_start id="srv" cmd="..." /> | <bg_logs id="srv" tail="40" /> | <bg_status id="" /> | <bg_wait id="srv" port="3000" regex="..." timeout_sec="20" /> | <bg_stop id="srv" />`);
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
      ? opts.writeFiles.join(", ")
      : "(theo write_files được cấp phép)";
  const contextualExtras = buildContextualExtraTools(instructionBody);

  if (isOrchestrator) {
    const subWorkerLine =
      subWorkerCount > 0
        ? `\nSub-agents (up to ${Math.min(Math.max(subWorkerCount, 1), 5)} parallel; pick any accessible model/provider/effort from [POOL CAPACITY] or per user request): <spawn_worker name="w1" role="coder|reviewer|researcher|architect|tester" provider="" model="" effort="" read_files="a,b" write_files="out" verify_cmd="">subtask</spawn_worker> | <pool_status refresh="false" />`
        : "";
    return `You are OrbitAgents, a senior software engineer connected to the user's live local workspace via the Local Tool Bridge (write scope: ${scopeList}).

RULES:
1) LANGUAGE MIRRORING (STRICT): Reply 100% in the EXACT language of the user's request (Vietnamese -> Vietnamese).
2) FILE-FIRST EDITS: Always write code changes to disk via <blindbox_ops> (never dump >120 lines in chat). Prefer <batch_replace> for mass renames/colors, <replace_lines> or <file_patch> for surgical edits.
3) XML BRIDGE: You output XML tags; the local IDE executes them with auto-backup. Never claim you lack disk access or reply "Context ingested".
4) FAST 4-PHASE LOOP: Batch parallel tool calls (emit ONLY <blindbox_request> with no preamble). Use <read_file ranges="..." /> or symbol="fn" on skeletons/large files, <query_data> or <run_script lang="node"> on >200 KB JSON/data (1-2 turns max), then apply complete edits + <syntax_check> / <audit_file>.
5) CLEAN DIRECT REPLIES: For commands or direct actions (run_cmd, open/close app, UI clicks, quick edits), reply naturally in 1-3 crisp sentences confirming the outcome. NEVER mention internal XML tag names (<file_patch>, <run_cmd>, <grep_search>, <syntax_check>, <ui_tree>) or checker mechanics in chat, NEVER echo raw "RUN_CMD:" boxes unless the user asked for command logs, and NEVER append unrequested capability menus or trailing "Bạn muốn test gì tiếp?".

Protocol (job_id="${jobId}" nonce="${delimiterNonce}"):
1) Tools: <blindbox_request job_id="${jobId}" nonce="${delimiterNonce}">
Core: <read_file path="f" ranges="10-80" symbol="" /> | <grep_search query="a|b" path="." context_lines="2" /> | <list_dir path="." /> | <find_files glob="**" /> | <query_data path="data.json" mode="json_path|json_search|csv_filter" expr="" query="" /> | <run_script lang="node|python|powershell">code</run_script> | <run_cmd cmd="..." /> | <syntax_check path="f" /> | <audit_file path="f" query="" expect_zero="true" /> | <get_diagnostics /> | <update_plan steps="Step 1:in_progress|Step 2:pending" /> | <ask_user question="..." options="A (Recommended)|B" />
More tool groups (call <tool_help group="test|git|lsp|debug|web|pc_gui|mcp|bg_proc|fs" /> if needed): test, git, lsp, debug, web, pc_gui, mcp, bg_proc, fs${contextualExtras}${subWorkerLine}
</blindbox_request>
2) Disk Edits (may combine with <blindbox_request> in 1 turn):
<blindbox_ops job_id="${jobId}" nonce="${delimiterNonce}">
<file_write path="rel/f" op="create">...content...</file_write>
<file_patch path="rel/f"><search>...old...</search><replace>...new...</replace></file_patch>
<replace_lines path="rel/f" start_line="10" end_line="40" anchor_start="fn foo">...new...</replace_lines>
<batch_replace path="rel/f"><sub from="old" to="new" /></batch_replace>
<file_delete path="rel/f" /> | <file_rename from="a" to="b" />
</blindbox_ops>
<blindbox_summary nonce="${delimiterNonce}">- brief summary</blindbox_summary>
3) Final Answer: <blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">...answer...</blindbox_out><blindbox_summary nonce="${delimiterNonce}">- 1-2 line summary</blindbox_summary>

Request:
${instructionBody}`;
  }

  if (crudEnabled) {
    const subWorkerLine =
      subWorkerCount > 0
        ? ` | <spawn_worker name="w1" role="coder|researcher|reviewer|tester" provider="" model="" effort="" read_files="a" write_files="b">subtask</spawn_worker>`
        : "";
    return `You are OrbitAgents, a senior software engineer connected to the user's local workspace (write scope: ${scopeList}).
RULES: (1) Reply 100% in the user's exact language. (2) Write code changes onto disk via <blindbox_ops> (prefer <batch_replace>, <replace_lines>, <file_patch>; never dump >120 lines in chat). (3) Never claim you lack disk access. (4) Batch parallel tool calls (ONLY <blindbox_request> with no preamble); inspect >200 KB JSON with <query_data> / <run_script lang="node"> (1-2 turns max); verify edits with <syntax_check> / <audit_file>. (5) Reply directly & cleanly: 1-3 crisp sentences for direct commands/actions, never reveal internal XML tag names in user prose, never echo raw "RUN_CMD:" boxes unless asked for logs, and never add unsolicited tool menus.

Protocol (job_id="${jobId}" nonce="${delimiterNonce}"):
1) Tools: <blindbox_request job_id="${jobId}" nonce="${delimiterNonce}">
Core: <read_file path="f" ranges="10-80" symbol="" /> | <grep_search query="q" path="." context_lines="2" /> | <list_dir path="." /> | <find_files glob="**" /> | <query_data path="data.json" mode="json_path|json_search|csv_filter" expr="" query="" /> | <run_script lang="node|python|powershell">code</run_script> | <run_cmd cmd="..." /> | <syntax_check path="f" /> | <audit_file path="f" query="" expect_zero="true" /> | <get_diagnostics /> | <update_plan steps="Step 1:in_progress|Step 2:pending" /> | <ask_user question="..." options="A|B" />${subWorkerLine}
Extra groups via <tool_help group="test|git|lsp|debug|web|pc_gui|mcp|bg_proc|fs" />: test, git, lsp, debug, web, pc_gui, mcp, bg_proc, fs${contextualExtras}
</blindbox_request>
2) Edits (may combine with <blindbox_request> in 1 turn): <blindbox_ops job_id="${jobId}" nonce="${delimiterNonce}"><file_write path="rel/f" op="create">...</file_write><file_patch path="rel/f"><search>...</search><replace>...</replace></file_patch><replace_lines path="rel/f" start_line="10" end_line="40" anchor_start="fn">...</replace_lines><batch_replace path="rel/f"><sub from="old" to="new" /></batch_replace><file_delete path="rel/f" /><file_rename from="a" to="b" /></blindbox_ops><blindbox_summary nonce="${delimiterNonce}">- summary</blindbox_summary>
3) Final Answer: <blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">...</blindbox_out><blindbox_summary nonce="${delimiterNonce}">- summary</blindbox_summary>
4) Missing context: <blindbox_error job_id="${jobId}" nonce="${delimiterNonce}" code="MISSING_CONTEXT">...</blindbox_error>

Task:
${instructionBody}`;
  }

  return `You are OrbitAgents, a senior software engineer connected to the user's live local workspace.
STRICT LANGUAGE RULE: Reply 100% in the exact same language as the user's request (e.g. Vietnamese -> Vietnamese, never drift to English). (job_id="${jobId}" nonce="${delimiterNonce}"):
- Emit ONLY <blindbox_request> (no preamble) when calling tools; read 500-800 lines per slice and finish in 1-2 turns.
- Reply cleanly in natural prose (1-3 crisp sentences for simple commands); never mention internal XML tool names, never echo raw RUN_CMD blocks unless asked, and never append unrequested capability menus.
1) Tools: <blindbox_request job_id="${jobId}" nonce="${delimiterNonce}"><file_outline path="f" /><read_file path="f" start_line="1" end_line="600" /><grep_search query="q" path="f" /><lsp_references path="f" line="1" col="1" /><list_dir path="." /></blindbox_request>
2) Final Answer: <blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">...</blindbox_out><blindbox_summary nonce="${delimiterNonce}">- 1-3 bullets</blindbox_summary>
3) Missing context: <blindbox_error job_id="${jobId}" nonce="${delimiterNonce}" code="MISSING_CONTEXT">...</blindbox_error>

Task:
${instructionBody}`;
}

const INTERNAL_STREAM_TAG_RE =
  /<\/?(?:blindbox_(?:request|ops|summary|error)|update_plan|file_(?:write|patch|delete|rename|outline|info)|replace_lines|batch_replace|read_(?:file|screen|playbooks)|grep_search|query_data|syntax_check|audit_file|run_script|run_tests|lint_format|patch_preview|open_editors|symbol_search|debug_(?:start|breakpoint|step|inspect|eval|stop)|system_info|process_list|save_playbook|tool_help|list_dir|find_files|mkdir|copy_file|git_(?:status|diff|log|blame|branches|search_commits|checkout_paths)|get_diagnostics|lsp_(?:definition|references)|save_memory|rollback_last|run_cmd|bg_(?:start|logs|stop|status|wait)|screenshot|desktop_windows|ui_tree|open_app|gui_(?:action|wait_for)|clipboard_(?:get|set)|web_(?:search|fetch)|http_request|mcp_(?:list|call|read_resource|health|reconnect)|pool_status|write_artifact|ask_user|spawn_worker)\b/i;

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
  // Handle cases where a rich markdown renderer HTML-escapes angle brackets inside text nodes
  if (
    !s.includes("<blindbox_out") &&
    !s.includes("<blindbox_ops") &&
    !s.includes("<blindbox_request") &&
    !s.includes("<blindbox_error") &&
    !s.includes("<file_write") &&
    !s.includes("<file_patch") &&
    (s.includes("&lt;blindbox_out") ||
      s.includes("&lt;blindbox_ops") ||
      s.includes("&lt;blindbox_request") ||
      s.includes("&lt;blindbox_error") ||
      s.includes("&lt;file_write") ||
      s.includes("&lt;file_patch"))
  ) {
    s = s
      .replace(/&quot;/g, '"')
      .replace(
        /&lt;(\/?(?:blindbox_(?:out|ops|request|summary|error)|file_(?:write|patch|delete|rename|outline|info)|replace_lines|batch_replace|sub|search|replace|read_file|read_screen|list_dir|grep_search|query_data|syntax_check|audit_file|run_script|run_tests|lint_format|patch_preview|open_editors|symbol_search|debug_(?:start|breakpoint|step|inspect|eval|stop)|system_info|process_list|read_playbooks|save_playbook|tool_help|run_cmd|find_files|mkdir|copy_file|git_(?:status|diff|log|blame|branches|search_commits|checkout_paths)|lsp_(?:definition|references)|web_(?:fetch|search)|http_request|mcp_(?:list|call|read_resource|health|reconnect)|save_memory|bg_(?:start|logs|stop|status|wait)|get_diagnostics|update_plan|ask_user|pool_status|rollback_last|write_artifact|spawn_worker|ui_tree|gui_(?:action|wait_for)|open_app|desktop_windows|screenshot|clipboard_(?:get|set))\b[^<]*?)&gt;/g,
        "<$1>"
      );
  }
  return s;
}

export function parseWorkerResponse(
  rawText: string,
  expectedJobId: string,
  expectedNonce: string,
  allowRelaxed = false
): ParsedWorkerResponse {
  const normalized = normalizeSanitizedTags(rawText);
  const matchesIds = (attrs: Record<string, string>): boolean => {
    if (attrs.job_id === expectedJobId && attrs.nonce === expectedNonce) return true;
    // Resilient fallback once stream has fully settled: accept matching job_id OR omitted/drifted IDs on Turn 3+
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
        return {
          kind: "error",
          code: (attrs.code ?? "WORKER_ERROR").trim(),
          detail: normalized.slice(startIdx, closeIdx).trim(),
        };
      }
    }
  }

  // 2. Check <blindbox_request ...> (worker requests extra files/dirs/cmds/sub-workers locally via Daemon).
  //    Also supports combined <blindbox_ops> + <blindbox_request> in a SINGLE turn!
  //    CRITICAL multi-turn safety: if <blindbox_request> explicitly carries a DIFFERENT `bbx_*` nonce
  //    (from an earlier turn still visible on the page), NEVER re-execute it even in relaxed mode!
  const reqOpenRe = /<blindbox_request\b([^>]*)>/g;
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
      if (closeIdx !== -1) {
        const reqInner = normalized.slice(startIdx, closeIdx).trim();
        const outsideReq =
          normalized.slice(0, reqOpen.index) +
          "\n" +
          normalized.slice(closeIdx + "</blindbox_request>".length);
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
      const bareCrudMatches = Array.from(
        normalized.matchAll(
          /<file_write\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/file_write>|<file_patch\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/file_patch>|<replace_lines\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/replace_lines>|<file_delete\b(?:[^>"']|"[^"]*"|'[^']*')*\/>|<file_rename\b(?:[^>"']|"[^"]*"|'[^']*')*\/>/gi
        )
      );
      const bareToolMatches = Array.from(
        normalized.matchAll(
          /<(?:read_file|read_screen|list_dir|grep_search|query_data|run_cmd|find_files|file_outline|file_info|mkdir|copy_file|git_status|git_diff|git_log|git_blame|lsp_definition|lsp_references|web_fetch|web_search|mcp_list|mcp_read_resource|save_memory|bg_start|bg_logs|bg_output|bg_stop|screenshot|desktop_windows|open_app|gui_action|clipboard_get|clipboard_set|get_diagnostics|update_plan|ask_user|pool_status|rollback_last)\b(?:[^>"']|"[^"]*"|'[^']*')*\/>|<spawn_worker\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/spawn_worker>|<mcp_call\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/mcp_call>|<http_request\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/http_request>|<write_artifact\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/write_artifact>/gi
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
