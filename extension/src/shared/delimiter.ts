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
        ? `<spawn_worker name="w1" read_files="a.ts,b.ts" write_files="out.ts" verify_cmd="">Subtask description</spawn_worker>  (runs IN PARALLEL on ${subWorkerCount} other Chrome accounts!)\n`
        : "";
    return `[ORBITAGENTS — PERSISTENT LEAD ORCHESTRATOR]
You are a Thin Lead Orchestrator in a persistent conversation (memory kept across turns). Reply in the user's language.
Allowed write scope: ${scopeList}

CORE RULES:
1. PARALLEL-FIRST (${subWorkerCount} sub-workers idle): If the task involves >=2 files (analysis, review, multi-file coding/refactor), IMMEDIATELY split independent files/subtasks across 2..${Math.min(Math.max(subWorkerCount, 1), 4)} parallel <spawn_worker> tags in Turn 1 (non-overlapping write_files). Do NOT hoard large file reads on your own account!
2. FAST PATH: For simple 1-file edits or quick questions, finish in 1 turn directly.
3. LARGE FILES: Never dump giant files; use <file_outline>, <grep_search>, or <read_file path="..." start_line="1" end_line="200" />.
4. VERIFY: After editing code, run <run_cmd> to build/test before giving the final answer.

EXACT OUTPUT FORMAT (job_id="${jobId}", nonce="${delimiterNonce}" — choose ONE mode per turn):

1) CALL TOOLS (pause & receive results on next turn):
<blindbox_request job_id="${jobId}" nonce="${delimiterNonce}">
<list_dir path="." />
<find_files glob="**/*.ts" />
<file_outline path="src/app.ts" />
<read_file path="src/app.ts" start_line="1" end_line="200" />
<grep_search query="keyword" path="src" />
<git_status />
<git_diff />
<run_cmd cmd="npm test" />
<web_fetch url="http://localhost:3000" />
<save_memory note="Short project convention/command to remember" />
${subWorkerLine}</blindbox_request>

2) APPLY FILE EDITS (auto-backup & 1-click Undo):
<blindbox_ops job_id="${jobId}" nonce="${delimiterNonce}">
<file_write path="rel/file.ext" op="create">...full content...</file_write>
<file_patch path="rel/existing.ext"><search>...old...</search><replace>...new...</replace></file_patch>
<file_delete path="rel/old.ext" />
<file_rename from="a.ext" to="b.ext" />
</blindbox_ops>
<blindbox_summary nonce="${delimiterNonce}">
- Concise summary of changes
</blindbox_summary>

3) FINAL USER ANSWER (clean Markdown):
<blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">
...complete Markdown response...
</blindbox_out>
<blindbox_summary nonce="${delimiterNonce}">
- 1-3 line summary
</blindbox_summary>

---
[USER REQUEST]
${instructionBody}`;
  }

  if (crudEnabled) {
    return `[ORBITAGENTS — AUTONOMOUS WORKER]
Scope: ${scopeList}. Reply concisely. Do NOT fabricate code/paths.
Choose ONE mode (job_id="${jobId}", nonce="${delimiterNonce}"):

1) NEED CONTEXT / CMD:
<blindbox_request job_id="${jobId}" nonce="${delimiterNonce}">
<read_file path="rel/file" start_line="1" end_line="200" />
<file_outline path="rel/file" />
<list_dir path="rel/dir" />
<grep_search query="text" path="src" />
<run_cmd cmd="npm test" />
</blindbox_request>

2) FILE CRUD (prefer <file_patch> for partial edits, <file_write> for new files):
<blindbox_ops job_id="${jobId}" nonce="${delimiterNonce}">
<file_write path="rel/file" op="create">...content...</file_write>
<file_patch path="rel/existing"><search>...old...</search><replace>...new...</replace></file_patch>
</blindbox_ops>
<blindbox_summary nonce="${delimiterNonce}">- what changed</blindbox_summary>

3) REPORT / ANALYSIS ONLY:
<blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">...full output...</blindbox_out>
<blindbox_summary nonce="${delimiterNonce}">- key findings</blindbox_summary>

4) MISSING CONTEXT:
<blindbox_error job_id="${jobId}" nonce="${delimiterNonce}" code="MISSING_CONTEXT">...missing info...</blindbox_error>

---
[TASK INSTRUCTION]
${instructionBody}`;
  }

  return `[SYSTEM EXECUTION CONTRACT — BLINDBOX WORKER]
Use ONLY attached context or tools below. Do NOT fabricate code/paths.
Choose ONE mode (job_id="${jobId}", nonce="${delimiterNonce}"):

1) NEED MORE CONTEXT (read slices of large files / search):
<blindbox_request job_id="${jobId}" nonce="${delimiterNonce}">
<file_outline path="rel/file" />
<read_file path="rel/file" start_line="1" end_line="200" />
<grep_search query="text" path="rel/file" />
<list_dir path="." />
</blindbox_request>

2) FINAL DELIVERABLE (wrap source code inside \`\`\`lang ... \`\`\`):
<blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">
...complete deliverable...
</blindbox_out>
<blindbox_summary nonce="${delimiterNonce}">
- 1-5 concise bullet points
</blindbox_summary>

3) CANNOT COMPLETE (MISSING CONTEXT):
<blindbox_error job_id="${jobId}" nonce="${delimiterNonce}" code="MISSING_CONTEXT">
...missing file/info...
</blindbox_error>

---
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
        /&lt;(\/?(?:blindbox_(?:out|ops|request|summary|error)|file_(?:write|patch|delete|rename)|search|replace|read_file|list_dir|grep_search|run_cmd|find_files|file_outline|git_status|git_diff|web_fetch|save_memory|spawn_worker)\b[^<]*?)&gt;/g,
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
