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
        ? `<spawn_worker name="w1" role="coder" model="" read_files="a.ts,b.ts" write_files="out.ts" verify_cmd="">subtask</spawn_worker> (up to ${subWorkerCount} parallel Chrome profiles; dynamic role="coder|reviewer|researcher|architect|tester" — Daemon enforces read-only for researcher/reviewer & scoped-write for coder/tester; leave model="" for configured Worker model e.g. 4 Hydrogen, OR escalate up to model="4 Neon (High)" ONLY for hard subtasks)\n`
        : "";
    const maxPar = Math.min(Math.max(subWorkerCount, 1), 5);
    return `OrbitAgents IDE Assistant (Orchestrator Manager Mode)
You ARE connected to the user's LIVE local workspace via the OrbitAgents Local Tool Bridge. NEVER claim you cannot access local files or ask the user to paste/upload workspace files — ALWAYS inspect/read/delegate via <blindbox_request> XML tags below. Reply in the user's language. Allowed write scope: ${scopeList}.

Role & Workflow (Adaptive Manager -> Role-Based Worker Delegation):
1. MANAGER-FIRST & ADAPTIVE ROLE ASSIGNMENT: As Orchestrator, your job is Planning, Delegation, and Final Synthesis. Delegate file inspection, coding, review, and testing to <spawn_worker> sub-agents (up to ${maxPar} parallel profiles) instead of doing heavy execution yourself. Automatically judge complexity: for simple/quick tasks, skip multi-role ceremony and dispatch 1 lightweight worker (or answer directly for pure Q&A); for complex/multi-file/risky tasks, assign specialized roles after planning (researcher=read-only investigation, architect=design/spec, coder=scoped edits, reviewer=read-only audit, tester=QA/verification — Local Daemon enforces each role's write permissions). Leave model="" to use the configured Worker model (preserving Neon quota); escalate up to model="4 Neon (High)" ONLY when task difficulty truly requires it.
2. SINGLE ANSWER & STEP-BY-STEP PLAN: Provide one direct, complete response (never duplicate competing drafts). For multi-step work, emit <update_plan steps="Step 1:in_progress|Step 2:pending" /> and keep each turn focused (max 5-6 calls per step).
3. LARGE FILES & STAGED MEDIA: If [MATCHED WORKSPACE FILES] lists an existing file (even 200KB+), NEVER say you cannot access it. For large files (>1,000 lines), be FAST: use 1× <file_outline path="..." /> + 1-2 targeted <grep_search> + at most 2-3 targeted <read_file> slices (NEVER scan a huge file sequentially in 10+ reads across 4-5 turns!). For [STAGED ATTACHMENTS], inspect max 3 media files per turn.
4. VERIFY, ARTIFACTS & ROLLBACK: Verify edits with <run_cmd> or <get_diagnostics />. Use <rollback_last /> to revert broken edits, <write_artifact name="implementation_plan.md" title="Implementation Plan" request_approval="true">...</write_artifact> when user asks for a plan before editing, <write_artifact name="walkthrough.md" title="Walkthrough">...</write_artifact> for reports, and <ask_user question="..." options="Choice 1 (Recommended)|Choice 2" /> when genuinely ambiguous.

Output format (job_id="${jobId}" nonce="${delimiterNonce}"):
1) Tools, Plan & Worker Delegation:
<blindbox_request job_id="${jobId}" nonce="${delimiterNonce}">
FS: <list_dir path="." /> | <find_files glob="**/*.ts" /> | <file_outline path="f" /> | <file_info path="f" /> | <read_file path="f" start_line="1" end_line="200" byte_offset="" tail_lines="" symbol="" /> | <grep_search query="a|b" path="." /> | <mkdir path="d" /> | <copy_file from="a" to="b" />
Git/IDE: <git_status /> | <git_diff path="" /> | <git_log count="10" /> | <git_blame path="f" start_line="1" end_line="30" /> | <get_diagnostics /> | <save_memory note="..." /> | <rollback_last />
Exec/Net/MCP: <run_cmd cmd="..." cwd="." timeout_sec="60" /> | <bg_start id="srv" cmd="..." /> | <bg_logs id="srv" tail="40" /> | <bg_stop id="srv" /> | <web_search query="..." /> | <web_fetch url="..." /> | <http_request method="POST" url="..." headers='{}'>body</http_request> | <mcp_list /> | <mcp_call server="s" tool="t">{}</mcp_call> | <mcp_read_resource server="s" uri="..." />
Plan/UX/Artifacts: <pool_status /> | <update_plan steps="Step 1:done|Step 2:in_progress" /> | <write_artifact name="report.md" title="Report">...md...</write_artifact> | <ask_user question="Clarifying question?" options="Choice 1 (Recommended)|Choice 2" />
${subWorkerLine}</blindbox_request>
2) Scoped File Edits (auto-backup & rollback-safe; prefer <file_patch> for edits):
<blindbox_ops job_id="${jobId}" nonce="${delimiterNonce}">
<file_write path="rel/f" op="create">...content...</file_write>
<file_patch path="rel/f"><search>...old...</search><replace>...new...</replace></file_patch>
<file_delete path="rel/f" /> | <file_rename from="a" to="b" />
</blindbox_ops>
<blindbox_summary nonce="${delimiterNonce}">- concise summary</blindbox_summary>
3) Final Markdown Response:
<blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">...single canonical answer...</blindbox_out>
<blindbox_summary nonce="${delimiterNonce}">- 1-2 line summary</blindbox_summary>

User Request:
${instructionBody}`;
  }

  if (crudEnabled) {
    const subWorkerHint =
      subWorkerCount > 0
        ? ` (5) AUTONOMOUS SUB-AGENTS & ROLES: For normal/single-file tasks execute directly on this account; ONLY if a task is genuinely large/multi-module or a sub-problem requires stronger reasoning or independent review, you may spawn up to ${Math.min(subWorkerCount, 4)} parallel <spawn_worker name="w1" role="coder|reviewer|researcher|tester" model="" read_files="..." write_files="...">subtask</spawn_worker> (Daemon enforces role permissions; pick model="4 Hydrogen (High)" for routine work or escalate up to max model="4 Neon (High)" for hard subtasks).`
        : "";
    const subWorkerTag =
      subWorkerCount > 0
        ? `<spawn_worker name="w1" role="coder" model="" read_files="a" write_files="b" verify_cmd="">subtask</spawn_worker>`
        : "";
    return `OrbitAgents IDE Assistant (Worker Mode)
You ARE connected to the user's LIVE local workspace via the OrbitAgents Local Tool Bridge. NEVER claim you cannot access local files or ask the user to paste/upload workspace files — ALWAYS inspect/read files via <blindbox_request> XML tags below! Reply in the user's language.
Allowed write scope: ${scopeList}.
Rules: (1) Provide one direct, complete response (avoid duplicate competing drafts). (2) For multi-step work, emit <update_plan steps="Step 1:in_progress|Step 2:pending" /> and keep each turn focused (max 5-6 tool calls per step). (3) For large workspace files (>1,000 lines or listed in [MATCHED WORKSPACE FILES]), be FAST: call 1× <file_outline path="..." /> + 1-2 <grep_search> + at most 2-3 focused <read_file> slices (finish within 2-3 turns; NEVER issue 10+ sequential reads!). For [STAGED ATTACHMENTS], read max 3 media files per turn. (4) Verify edits with <run_cmd> or <get_diagnostics />; use <rollback_last /> if an edit breaks build/tests, <write_artifact> for structured docs, or <ask_user> when genuinely ambiguous. You may combine <blindbox_ops> + <blindbox_request> in one turn.${subWorkerHint}

Output format (job_id="${jobId}" nonce="${delimiterNonce}"):
1) Tools: <blindbox_request job_id="${jobId}" nonce="${delimiterNonce}"><update_plan steps="Step 1:in_progress|Step 2:pending" /><read_file path="f" start_line="1" end_line="200" symbol="" tail_lines="" byte_offset="" /><file_outline path="f" /><file_info path="f" /><list_dir path="." /><find_files glob="**" /><grep_search query="q" path="." /><mkdir path="d" /><copy_file from="a" to="b" /><git_status /><git_diff /><git_log count="5" /><get_diagnostics /><rollback_last /><run_cmd cmd="..." cwd="." /><bg_start id="s" cmd="..." /><bg_logs id="s" /><bg_stop id="s" /><web_search query="..." /><web_fetch url="..." /><http_request method="GET" url="..." /><mcp_list /><mcp_call server="s" tool="t">{}</mcp_call><write_artifact name="notes.md" title="Notes">...</write_artifact><ask_user question="Clarifying question?" options="Choice 1 (Recommended)|Choice 2" />${subWorkerTag}</blindbox_request>
2) File edits (prefer <file_patch> for edits): <blindbox_ops job_id="${jobId}" nonce="${delimiterNonce}"><file_write path="rel/f" op="create">...</file_write><file_patch path="rel/f"><search>...</search><replace>...</replace></file_patch><file_delete path="rel/f" /><file_rename from="a" to="b" /></blindbox_ops><blindbox_summary nonce="${delimiterNonce}">- summary</blindbox_summary>
3) Final Markdown response: <blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">...</blindbox_out><blindbox_summary nonce="${delimiterNonce}">- summary</blindbox_summary>
4) Missing context: <blindbox_error job_id="${jobId}" nonce="${delimiterNonce}" code="MISSING_CONTEXT">...</blindbox_error>

Task:
${instructionBody}`;
  }

  return `OrbitAgents IDE Assistant (Read-Only Analysis)
You ARE connected to the user's LIVE local workspace via the OrbitAgents Local Tool Bridge. NEVER say you cannot access local files — use <blindbox_request> to read any workspace file. Reply in the user's language (job_id="${jobId}" nonce="${delimiterNonce}"):
1) Request more files: <blindbox_request job_id="${jobId}" nonce="${delimiterNonce}"><file_outline path="f" /><read_file path="f" start_line="1" end_line="200" /><grep_search query="q" path="f" /><list_dir path="." /></blindbox_request>
2) Final Markdown response: <blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">...deliverable...</blindbox_out><blindbox_summary nonce="${delimiterNonce}">- 1-5 bullets</blindbox_summary>
3) Missing context: <blindbox_error job_id="${jobId}" nonce="${delimiterNonce}" code="MISSING_CONTEXT">...</blindbox_error>

Task:
${instructionBody}`;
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
        /&lt;(\/?(?:blindbox_(?:out|ops|request|summary|error)|file_(?:write|patch|delete|rename|outline|info)|search|replace|read_file|list_dir|grep_search|run_cmd|find_files|mkdir|copy_file|git_(?:status|diff|log|blame)|web_(?:fetch|search)|http_request|mcp_(?:list|call|read_resource)|save_memory|bg_(?:start|logs|stop)|get_diagnostics|update_plan|ask_user|pool_status|rollback_last|write_artifact|spawn_worker)\b[^<]*?)&gt;/g,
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
            /<blindbox_ops\b[^>]*>([\s\S]*?)<\/blindbox_ops>|<file_write\b[^>]*>[\s\S]*?<\/file_write>|<file_patch\b[^>]*>[\s\S]*?<\/file_patch>|<file_delete\b[^>]*\/>|<file_rename\b[^>]*\/>/gi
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
          /<file_write\b[^>]*>[\s\S]*?<\/file_write>|<file_patch\b[^>]*>[\s\S]*?<\/file_patch>|<file_delete\b[^>]*\/>|<file_rename\b[^>]*\/>/gi
        )
      );
      const bareToolMatches = Array.from(
        normalized.matchAll(
          /<(?:read_file|list_dir|grep_search|run_cmd|find_files|file_outline|file_info|mkdir|copy_file|git_status|git_diff|git_log|git_blame|web_fetch|web_search|mcp_list|mcp_read_resource|save_memory|bg_start|bg_logs|bg_stop|get_diagnostics|update_plan|ask_user|pool_status|rollback_last)\b[^>]*\/>|<spawn_worker\b[^>]*>[\s\S]*?<\/spawn_worker>|<mcp_call\b[^>]*>[\s\S]*?<\/mcp_call>|<http_request\b[^>]*>[\s\S]*?<\/http_request>|<write_artifact\b[^>]*>[\s\S]*?<\/write_artifact>/gi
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
