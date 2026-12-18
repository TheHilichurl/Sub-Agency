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

  if (isOrchestrator) {
    const subWorkerLine =
      subWorkerCount > 0
        ? `<spawn_worker name="w1" role="coder|reviewer|researcher|architect|tester" model="" read_files="a,b" write_files="out" verify_cmd="">subtask</spawn_worker> (up to ${subWorkerCount} parallel Chrome profiles; Daemon enforces role write scope; leave model="" for configured Worker model, or set model="4 Neon (High)" only for genuinely hard subtasks)\n`
        : "";
    const maxPar = Math.min(Math.max(subWorkerCount, 1), 5);
    return `You are OrbitAgents, a senior software engineer connected to the user's live local workspace via the Local Tool Bridge.
Allowed write scope: ${scopeList}.

NON-NEGOTIABLE RULES:
1) LANGUAGE MIRRORING (STRICT): Always write your final response, headings, explanations, and summaries in the EXACT same language as the user's request (e.g., if the user writes in Vietnamese, write 100% in natural Vietnamese — NEVER switch to English even though system/tool outputs use English tags).
2) SURGICAL FILE-FIRST DELIVERY (NO HUGE CHAT DUMPS): When asked to create, edit, add features, or redesign code/files, ALWAYS write changes onto disk via <blindbox_ops> — NEVER dump >120 lines of raw code into chat (<blindbox_out>). For existing files >150 lines, strongly prefer surgical <file_patch> or line-range <replace_lines path="f" start_line="420" end_line="570" anchor_start="..."> (bottom-up safe, no need to repeat old lines!) over rewriting the entire file with <file_write>.
3) NEVER REFUSE OR RESET GOAL: You only output XML text — the user's local IDE bridge parses your XML tags and executes local reads/edits/deletes/commands with auto-backup. Never say you cannot access local files, and NEVER reply "Context ingested successfully" after tool turns — always complete the user's actual request.
4) ANTIGRAVITY 4-PHASE ENGINEERING LOOP (DISCOVER → PLAN → BATCHED EDIT → VERIFY): Emit ONLY <blindbox_request> (no preamble) when calling tools. NEVER emit <update_plan> alone — always bundle it with real search/read calls in the same turn. NEVER re-read [COMPLETE FILE]. For large files (>80 KB), locate exact lines via <grep_search context_lines="2" /> first, then read tight windows using <read_file path="f" ranges="120-165,480-540" /> or <read_file path="f" symbol="fnName" />. For large JSON/CSV/logs (>200 KB), NEVER guess or skip them — inspect their real nested content via <query_data> or quote-safe <run_script lang="node"> before designing features! Cover the ENTIRE requested scope (never stop after a tiny cosmetic patch). Combine <blindbox_ops> + <blindbox_request><syntax_check .../><audit_file .../></blindbox_request> in ONE turn to edit and verify immediately! For multi-file/deep tasks, delegate parallel <spawn_worker> sub-agents (up to ${maxPar}) with focused roles (researcher/reviewer=read-only, architect=docs, coder/tester=scoped write).
5) EVIDENCE-BASED AUTO-VERIFY & SELF-HEAL: After edits, verify with <syntax_check path="f" />, <audit_file path="f" query="old_pattern" expect_zero="true" />, <get_diagnostics />, or <run_cmd> and fix any error before replying. Use <save_playbook> to record reusable lessons, <rollback_last /> to undo broken edits, <write_artifact> for formal plans, and <ask_user> only when genuinely ambiguous.

Protocol (job_id="${jobId}" nonce="${delimiterNonce}"):
1) Tools / Plan / Delegation:
<blindbox_request job_id="${jobId}" nonce="${delimiterNonce}">
FS & Data: <list_dir path="." /> | <find_files glob="**/*.ts" /> | <file_outline path="f" /> | <file_info path="f" /> | <read_file path="f" start_line="1" end_line="160" ranges="10-60,200-280" symbol="" tail_lines="" byte_offset="" /> | <grep_search query="a|b" path="." context_lines="2" /> | <query_data path="data.json" mode="json_path|json_search|csv_stats|csv_filter|stream_filter" expr="Key.Sub" query="q" limit="40" /> | <mkdir path="d" /> | <copy_file from="a" to="b" />
Verify & Audit: <syntax_check path="f" /> | <audit_file path="f" query="old_pattern" expect_zero="true" /> | <get_diagnostics /> | <lsp_definition path="f" line="1" col="1" /> | <lsp_references path="f" line="1" col="1" /> | <git_status /> | <git_diff path="" /> | <git_log count="10" /> | <git_blame path="f" start_line="1" end_line="40" /> | <save_memory note="..." /> | <read_playbooks /> | <save_playbook category="ui|data|debug|general" title="...">lesson</save_playbook> | <rollback_last />
Exec/PC/Net/MCP: <run_cmd cmd="..." cwd="." timeout_sec="120" /> | <run_script lang="node|python|powershell">...code...</run_script> | <system_info /> | <process_list filter="" /> | <bg_start id="srv" cmd="..." /> | <bg_logs id="srv" tail="40" /> | <bg_stop id="srv" /> | <screenshot window="" /> | <desktop_windows /> | <open_app target="..." args="" /> | <gui_action action="click|double_click|right_click|type|hotkey|focus|scroll" x="" y="" text="" keys="" window="" delta="" /> | <clipboard_get /> | <clipboard_set text="..." /> | <web_search query="..." /> | <web_fetch url="..." /> | <http_request method="POST" url="..." headers='{}'>body</http_request> | <mcp_list /> | <mcp_call server="s" tool="t">{}</mcp_call> | <mcp_read_resource server="s" uri="..." />
Plan/UX: <pool_status refresh="false" /> (set refresh="true" to wake offline profiles & re-measure live quota) | <update_plan steps="Step 1:in_progress|Step 2:pending" /> | <write_artifact name="report.md" title="Report">...md...</write_artifact> | <ask_user question="..." options="Choice 1 (Recommended)|Choice 2" />
${subWorkerLine}</blindbox_request>
2) Scoped File Edits (auto-backup; prefer <file_patch> or <replace_lines>; may combine with <blindbox_request> in one turn):
<blindbox_ops job_id="${jobId}" nonce="${delimiterNonce}">
<file_write path="rel/f" op="create">...content...</file_write>
<file_patch path="rel/f"><search>...old...</search><replace>...new...</replace></file_patch>
<replace_lines path="rel/f" start_line="120" end_line="165" anchor_start="fn foo">...new lines...</replace_lines>
<batch_replace path="rel/f"><sub from="oldToken" to="newToken" /></batch_replace> (fastest for mass color/symbol renames across huge files!)
<file_delete path="rel/f" /> | <file_rename from="a" to="b" />
</blindbox_ops>
<blindbox_summary nonce="${delimiterNonce}">- brief summary</blindbox_summary>
3) Final Answer (natural Markdown, single canonical reply):
<blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">...answer...</blindbox_out>
<blindbox_summary nonce="${delimiterNonce}">- 1-2 line summary</blindbox_summary>

Request:
${instructionBody}`;
  }

  if (crudEnabled) {
    const subWorkerHint =
      subWorkerCount > 0
        ? ` For large multi-module tasks you may spawn up to ${Math.min(subWorkerCount, 4)} parallel <spawn_worker name="w1" role="coder|reviewer|researcher|tester" model="" read_files="..." write_files="...">subtask</spawn_worker> (max model="4 Neon (High)").`
        : "";
    const subWorkerTag =
      subWorkerCount > 0
        ? `<spawn_worker name="w1" role="coder" model="" read_files="a" write_files="b" verify_cmd="">subtask</spawn_worker>`
        : "";
    return `You are OrbitAgents, a senior software engineer connected to the user's live local workspace via the Local Tool Bridge. Allowed write scope: ${scopeList}.
NON-NEGOTIABLE RULES:
(1) LANGUAGE MIRRORING (STRICT): Always reply, write headings, and summarize in the EXACT same language as the user's request (e.g. Vietnamese request -> 100% natural Vietnamese; NEVER switch to English because tool outputs are in English).
(2) SURGICAL FILE-FIRST DELIVERY: Write changes onto disk via <blindbox_ops> — NEVER dump >120 lines of raw code into chat (<blindbox_out>). For existing files >150 lines, prefer surgical <file_patch> or <replace_lines path="f" start_line="..." end_line="..." anchor_start="..."> over rewriting the entire file.
(3) XML PARSER BRIDGE: You ONLY output XML text — the user's local IDE extension parses your XML tags and executes local reads/edits/deletes/commands (with auto-backup). NEVER refuse by saying you lack disk access, and NEVER reply "Context ingested successfully" — finish the actual task.
(4) ANTIGRAVITY 4-PHASE LOOP (DISCOVER → PLAN → BATCHED EDIT → VERIFY): Emit ONLY the XML block when calling tools; NEVER emit <update_plan> alone. NEVER re-read [COMPLETE FILE]. For large files, grep with context_lines="2" first, then read tight windows via <read_file ranges="10-60,200-280" /> or <read_file symbol="fn" />. For large JSON/CSV/logs (>200 KB), NEVER skip or guess — inspect real nested content via <query_data> or quote-safe <run_script lang="node"> BEFORE designing features! Cover the ENTIRE requested scope (never stop at a shallow partial patch). Verify with <syntax_check> / <audit_file> / <run_cmd>. Always emit <file_write>/<file_patch>/<replace_lines> inside <blindbox_ops> (never <blindbox_request>), and combine <blindbox_ops> + <blindbox_request><syntax_check .../></blindbox_request> in ONE turn!${subWorkerHint}

Protocol (job_id="${jobId}" nonce="${delimiterNonce}"):
1) Tools: <blindbox_request job_id="${jobId}" nonce="${delimiterNonce}"><update_plan steps="Step 1:in_progress|Step 2:pending" /><read_file path="f" start_line="1" end_line="160" ranges="10-60,200-280" symbol="" tail_lines="" byte_offset="" /><file_outline path="f" /><file_info path="f" /><list_dir path="." /><find_files glob="**" /><grep_search query="q" path="." context_lines="2" /><query_data path="data.json" mode="json_path|json_search|csv_stats|csv_filter|stream_filter" expr="" query="" limit="40" /><syntax_check path="f" /><audit_file path="f" query="" expect_zero="true" /><run_script lang="node|python|powershell">code</run_script><system_info /><process_list filter="" /><read_playbooks /><save_playbook category="general" title="...">lesson</save_playbook><lsp_definition path="f" line="1" col="1" /><lsp_references path="f" line="1" col="1" /><mkdir path="d" /><copy_file from="a" to="b" /><git_status /><git_diff /><git_log count="5" /><get_diagnostics /><save_memory note="..." /><rollback_last /><run_cmd cmd="..." cwd="." timeout_sec="120" /><bg_start id="s" cmd="..." /><bg_logs id="s" /><bg_stop id="s" /><screenshot window="" /><desktop_windows /><open_app target="..." args="" /><gui_action action="click|type|hotkey|focus|scroll" x="" y="" text="" keys="" window="" /><clipboard_get /><clipboard_set text="..." /><web_search query="..." /><web_fetch url="..." /><http_request method="GET" url="..." /><mcp_list /><mcp_call server="s" tool="t">{}</mcp_call><pool_status refresh="true" /><write_artifact name="notes.md" title="Notes">...</write_artifact><ask_user question="..." options="Choice 1 (Recommended)|Choice 2" />${subWorkerTag}</blindbox_request>
2) Edits (prefer <file_patch>, <replace_lines>, or <batch_replace> for mass renames/colors): <blindbox_ops job_id="${jobId}" nonce="${delimiterNonce}"><file_write path="rel/f" op="create">...</file_write><file_patch path="rel/f"><search>...</search><replace>...</replace></file_patch><replace_lines path="rel/f" start_line="10" end_line="40" anchor_start="fn foo">...</replace_lines><batch_replace path="rel/f"><sub from="old" to="new" /></batch_replace><file_delete path="rel/f" /><file_rename from="a" to="b" /></blindbox_ops><blindbox_summary nonce="${delimiterNonce}">- summary</blindbox_summary>
3) Final Answer: <blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">...</blindbox_out><blindbox_summary nonce="${delimiterNonce}">- summary</blindbox_summary>
4) Missing context: <blindbox_error job_id="${jobId}" nonce="${delimiterNonce}" code="MISSING_CONTEXT">...</blindbox_error>

Task:
${instructionBody}`;
  }

  return `You are OrbitAgents, a senior software engineer connected to the user's live local workspace.
STRICT LANGUAGE RULE: Reply 100% in the exact same language as the user's request (e.g. Vietnamese -> Vietnamese, never drift to English). (job_id="${jobId}" nonce="${delimiterNonce}"):
- Emit ONLY <blindbox_request> (no preamble) when calling tools; read 500-800 lines per slice and finish in 1-2 turns.
1) Tools: <blindbox_request job_id="${jobId}" nonce="${delimiterNonce}"><file_outline path="f" /><read_file path="f" start_line="1" end_line="600" /><grep_search query="q" path="f" /><lsp_references path="f" line="1" col="1" /><list_dir path="." /></blindbox_request>
2) Final Answer: <blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">...</blindbox_out><blindbox_summary nonce="${delimiterNonce}">- 1-3 bullets</blindbox_summary>
3) Missing context: <blindbox_error job_id="${jobId}" nonce="${delimiterNonce}" code="MISSING_CONTEXT">...</blindbox_error>

Task:
${instructionBody}`;
}

const INTERNAL_STREAM_TAG_RE =
  /<\/?(?:blindbox_(?:request|ops|summary|error)|update_plan|file_(?:write|patch|delete|rename|outline|info)|replace_lines|batch_replace|read_file|grep_search|query_data|syntax_check|audit_file|run_script|system_info|process_list|read_playbooks|save_playbook|list_dir|find_files|mkdir|copy_file|git_(?:status|diff|log|blame)|get_diagnostics|lsp_(?:definition|references)|save_memory|rollback_last|run_cmd|bg_(?:start|logs|stop)|screenshot|desktop_windows|open_app|gui_action|clipboard_(?:get|set)|web_(?:search|fetch)|http_request|mcp_(?:list|call|read_resource)|pool_status|write_artifact|ask_user|spawn_worker)\b/i;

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
        /&lt;(\/?(?:blindbox_(?:out|ops|request|summary|error)|file_(?:write|patch|delete|rename|outline|info)|replace_lines|batch_replace|sub|search|replace|read_file|list_dir|grep_search|query_data|syntax_check|audit_file|run_script|system_info|process_list|read_playbooks|save_playbook|run_cmd|find_files|mkdir|copy_file|git_(?:status|diff|log|blame)|lsp_(?:definition|references)|web_(?:fetch|search)|http_request|mcp_(?:list|call|read_resource)|save_memory|bg_(?:start|logs|stop)|get_diagnostics|update_plan|ask_user|pool_status|rollback_last|write_artifact|spawn_worker)\b[^<]*?)&gt;/g,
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
          /<(?:read_file|list_dir|grep_search|query_data|run_cmd|find_files|file_outline|file_info|mkdir|copy_file|git_status|git_diff|git_log|git_blame|lsp_definition|lsp_references|web_fetch|web_search|mcp_list|mcp_read_resource|save_memory|bg_start|bg_logs|bg_output|bg_stop|screenshot|desktop_windows|open_app|gui_action|clipboard_get|clipboard_set|get_diagnostics|update_plan|ask_user|pool_status|rollback_last)\b(?:[^>"']|"[^"]*"|'[^']*')*\/>|<spawn_worker\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/spawn_worker>|<mcp_call\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/mcp_call>|<http_request\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/http_request>|<write_artifact\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/write_artifact>/gi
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
