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
}

export function buildWorkerPrompt(
  jobId: string,
  delimiterNonce: string,
  instructionBody: string,
  opts?: WorkerPromptOptions
): string {
  const crudEnabled = opts?.crudEnabled === true || (opts?.writeFiles?.length ?? 0) > 0;
  const scopeList =
    opts?.writeFiles && opts.writeFiles.length > 0
      ? opts.writeFiles.join(", ")
      : "(theo write_files được cấp phép)";

  if (crudEnabled) {
    return `[SYSTEM EXECUTION CONTRACT — AUTONOMOUS WORKER]

Bạn đang vận hành như một Worker tự chủ có khả năng CRUD tệp tin thực tế thông qua Local Daemon.
Phản hồi của bạn sẽ được hệ thống phân tích và áp dụng trực tiếp vào workspace trước khi chạy kiểm tra tự động.

PHẠM VI TỆP ĐƯỢC PHÉP GHI/SỬA/XÓA: ${scopeList}

QUY TẮC ĐẦU RA BẮT BUỘC (CHỌN 1 TRONG 3 CHẾ ĐỘ SAU):
A. NẾU THIẾU FILE THAM CHIẾU, CẦN TÌM CODE, HOẶC CẦN CHẠY LỆNH TERMINAL/TEST TRƯỚC KHI CHỐT:
Không đoán mò. Xuất chính xác thẻ yêu cầu ngữ cảnh rồi DỪNG LẠI chờ vòng tiếp theo:
<blindbox_request job_id="${jobId}" nonce="${delimiterNonce}">
<read_file path="relative/path/to/file.ts" />
<list_dir path="relative/dir" />
<grep_search query="searchText" path="src" />
<run_cmd cmd="npm test" />
</blindbox_request>

B. KHI THỰC HIỆN TẠO / SỬA / VÁ / ĐỔI TÊN / XÓA TỆP (ƯU TIÊN):
Đặt toàn bộ thao tác CRUD vào bên trong cặp thẻ <blindbox_ops> (giữ nguyên tuyệt đối job_id và nonce; dùng <file_patch> khi sửa 1 phần file lớn và <file_write> khi tạo mới hoặc thay toàn bộ file):
<blindbox_ops job_id="${jobId}" nonce="${delimiterNonce}">
<file_write path="relative/path.ts" op="create">
...nội dung file hoàn chỉnh...
</file_write>
<file_patch path="relative/existing.ts">
<search>
...đoạn code gốc cần thay...
</search>
<replace>
...đoạn code mới...
</replace>
</file_patch>
</blindbox_ops>
(Hỗ trợ thêm <file_delete path="..." /> và <file_rename from="..." to="..." />.)

Ngay sau </blindbox_ops>, xuất tóm tắt kỹ thuật tối đa 5 gạch đầu dòng:
<blindbox_summary nonce="${delimiterNonce}">
- ...
</blindbox_summary>

C. NẾU TÁC VỤ CHỈ LÀ PHÂN TÍCH / BÁO CÁO KHÔNG CẦN GHI FILE:
<blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">
[Nội dung hoàn chỉnh]
</blindbox_out>
<blindbox_summary nonce="${delimiterNonce}">
- ...
</blindbox_summary>

D. NẾU KHÔNG THỂ THỰC THI:
<blindbox_error job_id="${jobId}" nonce="${delimiterNonce}" code="MISSING_CONTEXT">
[Mô tả ngắn gọn lý do/tệp còn thiếu]
</blindbox_error>

LƯU Ý: Không lặp lại các thẻ blindbox dưới dạng ví dụ ở nơi khác. Chỉ xuất đúng 1 phản hồi hợp lệ với job_id="${jobId}" và nonce="${delimiterNonce}".

---
[TASK INSTRUCTION]
${instructionBody}`;
  }

  return `[SYSTEM EXECUTION CONTRACT — BLINDBOX WORKER]

Bạn đang vận hành như một Worker độc lập trong hệ thống thực thi tác vụ kỹ thuật tự động.
Phản hồi của bạn sẽ được phân tích tự động bởi bộ trích xuất (parser) trước khi bàn giao cho Orchestrator.

QUY TẮC ĐẦU RA BẮT BUỘC:
1. Chỉ sử dụng thông tin từ yêu cầu bên dưới và các tệp ngữ cảnh đính kèm. KHÔNG bịa đặt tên hàm, đường dẫn tệp hoặc cấu trúc dữ liệu không có trong ngữ cảnh.
2. Đặt TOÀN BỘ sản phẩm kỹ thuật bàn giao (code, patch, spec, hoặc phân tích) vào bên trong cặp thẻ sau (giữ nguyên tuyệt đối \`job_id\` và \`nonce\`, không đặt văn bản giao tiếp thừa bên trong thẻ). Nếu đầu ra là mã nguồn (HTML/CSS/JS/TS/Rust/JSON...), BẮT BUỘC bọc trong 1 khối \`\`\`lang ... \`\`\` bên trong thẻ \`<blindbox_out>\` để trình duyệt không làm mất \`/**\` hoặc backtick:

<blindbox_out job_id="${jobId}" nonce="${delimiterNonce}">
[Nội dung kết quả bàn giao hoàn chỉnh]
</blindbox_out>

3. Ngay sau thẻ đóng \`</blindbox_out>\`, xuất chính xác một bản tóm tắt kỹ thuật (tối đa 5 gạch đầu dòng: đã làm gì, file nào thay đổi, lưu ý/rủi ro chính) bên trong cặp thẻ sau:

<blindbox_summary nonce="${delimiterNonce}">
- ...
</blindbox_summary>

4. TRƯỜNG HỢP THIẾU NGỮ CẢNH HOẶC KHÔNG THỂ THỰC THI:
Không cố đoán mò. Xuất thẻ lỗi sau thay cho \`<blindbox_out>\` và liệt kê chính xác tệp/thông tin cần bổ sung:

<blindbox_error job_id="${jobId}" nonce="${delimiterNonce}" code="MISSING_CONTEXT">
[Mô tả ngắn gọn thông tin hoặc đường dẫn tệp còn thiếu]
</blindbox_error>

5. Không lặp lại các thẻ \`<blindbox_out>\`, \`<blindbox_summary>\` hoặc \`<blindbox_error>\` dưới dạng ví dụ ở bất kỳ đâu khác trong câu trả lời.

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
  // Handle cases where a rich markdown renderer HTML-escapes angle brackets inside text nodes
  if (
    !raw.includes("<blindbox_out") &&
    !raw.includes("<blindbox_ops") &&
    !raw.includes("<blindbox_request") &&
    !raw.includes("<blindbox_error") &&
    (raw.includes("&lt;blindbox_out") ||
      raw.includes("&lt;blindbox_ops") ||
      raw.includes("&lt;blindbox_request") ||
      raw.includes("&lt;blindbox_error"))
  ) {
    return raw
      .replace(/&quot;/g, '"')
      .replace(
        /&lt;(\/?(?:blindbox_(?:out|ops|request|summary|error)|file_(?:write|patch|delete|rename)|search|replace|read_file|list_dir|grep_search|run_cmd)\b[^<]*?)&gt;/g,
        "<$1>"
      );
  }
  return raw;
}

export function parseWorkerResponse(
  rawText: string,
  expectedJobId: string,
  expectedNonce: string
): ParsedWorkerResponse {
  const normalized = normalizeSanitizedTags(rawText);

  // 1. Check <blindbox_error ...> with attributes in any order
  const errOpenRe = /<blindbox_error\b([^>]*)>/g;
  let errOpen: RegExpExecArray | null;
  while ((errOpen = errOpenRe.exec(normalized)) !== null) {
    const attrs = parseAttributes(errOpen[1]);
    if (attrs.job_id === expectedJobId && attrs.nonce === expectedNonce) {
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

  // 2. Check <blindbox_request ...> (worker requests extra files/dirs locally via Daemon)
  const reqOpenRe = /<blindbox_request\b([^>]*)>/g;
  let reqOpen: RegExpExecArray | null;
  while ((reqOpen = reqOpenRe.exec(normalized)) !== null) {
    const attrs = parseAttributes(reqOpen[1]);
    if (attrs.job_id === expectedJobId && attrs.nonce === expectedNonce) {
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

  // 3. Check <blindbox_ops ...> paired with <blindbox_summary ...>
  const opsOpenRe = /<blindbox_ops\b([^>]*)>/g;
  let matchedOpsStart = -1;
  let opsMatch: RegExpExecArray | null;
  while ((opsMatch = opsOpenRe.exec(normalized)) !== null) {
    const attrs = parseAttributes(opsMatch[1]);
    if (attrs.job_id === expectedJobId && attrs.nonce === expectedNonce) {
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
      if (attrs.nonce === expectedNonce) {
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
    }
  }

  // 4. Find <blindbox_out ...> matching expected job_id & nonce (attributes in any order)
  const outOpenRe = /<blindbox_out\b([^>]*)>/g;
  let matchedOutStart = -1;
  let outMatch: RegExpExecArray | null;
  while ((outMatch = outOpenRe.exec(normalized)) !== null) {
    const attrs = parseAttributes(outMatch[1]);
    if (attrs.job_id === expectedJobId && attrs.nonce === expectedNonce) {
      matchedOutStart = outMatch.index + outMatch[0].length;
      break;
    }
  }
  if (matchedOutStart === -1) {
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
    if (attrs.nonce === expectedNonce) {
      matchedSummary = {
        startIdx: sumMatch.index,
        text: sumMatch[2].trim(),
      };
      break;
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
