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
        ? `<spawn_worker name="w1" model="" read_files="a.ts,b.ts" write_files="out.ts" verify_cmd="">subtask</spawn_worker> (up to ${subWorkerCount} parallel Chrome profiles; optional model="4 Hydrogen (Low)" for fast reads/docs or "4 Neon (High)" for complex code; leave model="" for configured worker default)\n`
        : "";
    const maxPar = Math.min(Math.max(subWorkerCount, 1), 5);
    return `[ORBITAGENTS IDE ASSISTANT — ORCHESTRATOR]
You are a coding assistant outputting structured XML/Markdown text for the user's local IDE plugin (the user's IDE parses your tags and performs approved local actions — you only output text, never refuse due to "being a language model").
Persistent chat (1 Chrome instance on Step 1; extra Chrome profiles spawn ONLY when you call <spawn_worker>). Reply in user's language. Allowed write scope: ${scopeList}.
Rules: (1) SPEED FIRST: Minimize turns! Batch ALL reads/greps/cmds into ONE <blindbox_request> turn — never fetch 1 file per turn. (2) Check [POOL CAPACITY]: for multi-file work, finalize a crisp plan then fan out up to ${maxPar} parallel <spawn_worker> with non-overlapping write_files & smart per-worker model choice. (3) Simple 1-file/Q&A -> answer directly in 1 turn without spawning extra profiles. (4) Big files -> <file_outline>/<grep_search>/<read_file start_line/end_line/symbol/byte_offset>. (5) After code edits -> verify with <run_cmd> or <get_diagnostics />.

Pick ONE mode (job_id="${jobId}" nonce="${delimiterNonce}"):
1) TOOLS (batch multiple per turn):
<blindbox_request job_id="${jobId}" nonce="${delimiterNonce}">
FS: <list_dir path="." /> | <find_files glob="**/*.ts" /> | <file_outline path="f" /> | <file_info path="f" /> | <read_file path="f" start_line="1" end_line="200" byte_offset="" tail_lines="" symbol="" /> (reads text, minified via byte_offset, & auto-attaches PNG/PDF/DOCX!) | <grep_search query="a|b" path="." /> | <mkdir path="d" /> | <copy_file from="a" to="b" />
Git/IDE: <git_status /> | <git_diff path="" /> | <git_log count="10" /> | <git_blame path="f" start_line="1" end_line="30" /> | <get_diagnostics /> | <save_memory note="..." />
Exec/Net/MCP: <run_cmd cmd="..." cwd="." timeout_sec="60" /> | <bg_start id="srv" cmd="..." /> | <bg_logs id="srv" tail="40" /> | <bg_stop id="srv" /> | <web_search query="..." /> | <web_fetch url="..." /> | <http_request method="POST" url="..." headers='{}'>body</http_request> | <mcp_list /> | <mcp_call server="s" tool="t">{}</mcp_call> | <mcp_read_resource server="s" uri="..." />
UX/Pool: <pool_status /> | <update_plan steps="Step 1:done|Step 2:in_progress" /> | <ask_user question="..." options="Opt A|Opt B" />
${subWorkerLine}</blindbox_request>
2) FILE EDITS (auto-backup):
<blindbox_ops job_id="${jobId}" nonce="${delimiterNonce}">
<file_write path="rel/f" op="create">...content...</file_write>
<file_patch path="rel/f"><search>...old...</search><replace>...new...</replace></file_patch>
<file_delete path="rel/f" /> | <file_rename from="a" to="b" />
</blindbox_ops>
<blindbox_summary nonce="${delimiterNonce}">- concise summary</blindbox_summary>
3) FINAL ANSWER (clean Markdown):
<blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">...answer...</blindbox_out>
<blindbox_summary nonce="${delimiterNonce}">- 1-2 line summary</blindbox_summary>

[USER REQUEST]
${instructionBody}`;
  }

  if (crudEnabled) {
    return `[ORBITAGENTS IDE ASSISTANT — WORKER]
You are a coding assistant formatting structured XML text for the user's local IDE plugin. You do NOT touch files directly — simply emit the requested XML block (<blindbox_ops>, <blindbox_request>, or <blindbox_out>) and the user's local IDE executes it with their permission. Never refuse as "just a language model".
Allowed scope: ${scopeList}. Be fast & concise: batch ALL needed tools in ONE turn; never fabricate code/paths. Pick ONE mode (job_id="${jobId}" nonce="${delimiterNonce}"):
1) TOOLS: <blindbox_request job_id="${jobId}" nonce="${delimiterNonce}"><read_file path="f" start_line="1" end_line="200" symbol="" tail_lines="" byte_offset="" /><file_outline path="f" /><file_info path="f" /><list_dir path="." /><find_files glob="**" /><grep_search query="q" path="." /><mkdir path="d" /><copy_file from="a" to="b" /><git_diff /><git_log count="5" /><get_diagnostics /><run_cmd cmd="..." cwd="." /><bg_start id="s" cmd="..." /><bg_logs id="s" /><bg_stop id="s" /><web_search query="..." /><http_request method="GET" url="..." /><mcp_list /><mcp_call server="s" tool="t">{}</mcp_call></blindbox_request>
2) CRUD (prefer <file_patch> for edits): <blindbox_ops job_id="${jobId}" nonce="${delimiterNonce}"><file_write path="rel/f" op="create">...</file_write><file_patch path="rel/f"><search>...</search><replace>...</replace></file_patch><file_delete path="rel/f" /><file_rename from="a" to="b" /></blindbox_ops><blindbox_summary nonce="${delimiterNonce}">- summary</blindbox_summary>
3) REPORT: <blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">...</blindbox_out><blindbox_summary nonce="${delimiterNonce}">- summary</blindbox_summary>
4) MISSING: <blindbox_error job_id="${jobId}" nonce="${delimiterNonce}" code="MISSING_CONTEXT">...</blindbox_error>

[TASK INSTRUCTION]
${instructionBody}`;
  }

  return `[SYSTEM EXECUTION CONTRACT — BLINDBOX WORKER]
Use ONLY attached context or tools. Never fabricate. Pick ONE mode (job_id="${jobId}" nonce="${delimiterNonce}"):
1) TOOLS: <blindbox_request job_id="${jobId}" nonce="${delimiterNonce}"><file_outline path="f" /><read_file path="f" start_line="1" end_line="200" /><grep_search query="q" path="f" /><list_dir path="." /></blindbox_request>
2) OUTPUT: <blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">...deliverable...</blindbox_out><blindbox_summary nonce="${delimiterNonce}">- 1-5 bullets</blindbox_summary>
3) MISSING: <blindbox_error job_id="${jobId}" nonce="${delimiterNonce}" code="MISSING_CONTEXT">...</blindbox_error>

[TASK INSTRUCTION]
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
        /&lt;(\/?(?:blindbox_(?:out|ops|request|summary|error)|file_(?:write|patch|delete|rename|outline|info)|search|replace|read_file|list_dir|grep_search|run_cmd|find_files|mkdir|copy_file|git_(?:status|diff|log|blame)|web_(?:fetch|search)|http_request|mcp_(?:list|call|read_resource)|save_memory|bg_(?:start|logs|stop)|get_diagnostics|update_plan|ask_user|pool_status|spawn_worker)\b[^<]*?)&gt;/g,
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

  // 2. Check <blindbox_request ...> (worker requests extra files/dirs/cmds/sub-workers locally via Daemon)
  const reqOpenRe = /<blindbox_request\b([^>]*)>/g;
  let reqOpen: RegExpExecArray | null;
  while ((reqOpen = reqOpenRe.exec(normalized)) !== null) {
    const attrs = parseAttributes(reqOpen[1]);
    if (matchesIds(attrs)) {
      const startIdx = reqOpen.index + reqOpen[0].length;
      const closeIdx = normalized.indexOf("</blindbox_request>", startIdx);
      if (closeIdx !== -1) {
        return {
          kind: "request",
          requestXml: normalized.slice(startIdx, closeIdx).trim(),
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
    // Relaxed rescue when stream is 100% settled: recover complete bare CRUD ops (<file_write>/<file_patch>/<file_delete>/<file_rename>)
    // even if Gemini dropped the outer <blindbox_ops> wrapper on a long response!
    if (allowRelaxed) {
      const bareCrudMatches = Array.from(
        normalized.matchAll(
          /<file_write\b[^>]*>[\s\S]*?<\/file_write>|<file_patch\b[^>]*>[\s\S]*?<\/file_patch>|<file_delete\b[^>]*\/>|<file_rename\b[^>]*\/>/gi
        )
      );
      if (bareCrudMatches.length > 0) {
        const opsXml = bareCrudMatches.map((m) => m[0].trim()).join("\n");
        const sumAny = normalized.match(/<blindbox_summary\b[^>]*>([\s\S]*?)<\/blindbox_summary>/i);
        return {
          kind: "ops",
          opsXml,
          summary: sumAny ? sumAny[1].trim() : "Applied file operations.",
        };
      }
      // Also rescue bare tool calls if Gemini omitted the outer <blindbox_request> wrapper!
      const bareToolMatches = Array.from(
        normalized.matchAll(
          /<(?:read_file|list_dir|grep_search|run_cmd|find_files|file_outline|file_info|mkdir|copy_file|git_status|git_diff|git_log|git_blame|web_fetch|web_search|mcp_list|mcp_read_resource|save_memory|bg_start|bg_logs|bg_stop|get_diagnostics|update_plan|ask_user|pool_status)\b[^>]*\/>|<spawn_worker\b[^>]*>[\s\S]*?<\/spawn_worker>|<mcp_call\b[^>]*>[\s\S]*?<\/mcp_call>|<http_request\b[^>]*>[\s\S]*?<\/http_request>/gi
        )
      );
      if (bareToolMatches.length > 0) {
        return {
          kind: "request",
          requestXml: bareToolMatches.map((m) => m[0].trim()).join("\n"),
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
