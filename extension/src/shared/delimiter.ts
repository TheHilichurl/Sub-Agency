export type ParsedWorkerResponse =
  | {
      kind: "success";
      artifact: string;
      summary: string;
    }
  | {
      kind: "error";
      code: string;
      detail: string;
    }
  | {
      kind: "incomplete";
    };

export function buildWorkerPrompt(
  jobId: string,
  delimiterNonce: string,
  instructionBody: string
): string {
  return `[SYSTEM EXECUTION CONTRACT — BLINDBOX WORKER]

Bạn đang vận hành như một Worker độc lập trong hệ thống thực thi tác vụ kỹ thuật tự động.
Phản hồi của bạn sẽ được phân tích tự động bởi bộ trích xuất (parser) trước khi bàn giao cho Orchestrator.

QUY TẮC ĐẦU RA BẮT BUỘC:
1. Chỉ sử dụng thông tin từ yêu cầu bên dưới và các tệp ngữ cảnh đính kèm. KHÔNG bịa đặt tên hàm, đường dẫn tệp hoặc cấu trúc dữ liệu không có trong ngữ cảnh.
2. Đặt TOÀN BỘ sản phẩm kỹ thuật bàn giao (code, patch, spec, hoặc phân tích) vào bên trong cặp thẻ sau (giữ nguyên tuyệt đối \`job_id\` và \`nonce\`, không đặt văn bản giao tiếp thừa bên trong thẻ):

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

export function parseWorkerResponse(
  rawText: string,
  expectedJobId: string,
  expectedNonce: string
): ParsedWorkerResponse {
  const safeJob = escapeRegExp(expectedJobId);
  const safeNonce = escapeRegExp(expectedNonce);

  const errorRegex = new RegExp(
    `<blindbox_error\\s+job_id="${safeJob}"\\s+nonce="${safeNonce}"\\s+code="([^"]+)"\\s*>([\\s\\S]*?)<\\/blindbox_error>`,
    "m"
  );
  const errorMatch = errorRegex.exec(rawText);
  if (errorMatch) {
    return {
      kind: "error",
      code: errorMatch[1].trim(),
      detail: errorMatch[2].trim(),
    };
  }

  const outRegex = new RegExp(
    `<blindbox_out\\s+job_id="${safeJob}"\\s+nonce="${safeNonce}"\\s*>([\\s\\S]*?)<\\/blindbox_out>`,
    "m"
  );
  const outMatch = outRegex.exec(rawText);
  if (!outMatch) {
    return { kind: "incomplete" };
  }

  const afterOut = rawText.slice(outMatch.index + outMatch[0].length);
  const summaryRegex = new RegExp(
    `<blindbox_summary\\s+nonce="${safeNonce}"\\s*>([\\s\\S]*?)<\\/blindbox_summary>`,
    "m"
  );
  const summaryMatch = summaryRegex.exec(afterOut);
  if (!summaryMatch) {
    return { kind: "incomplete" };
  }

  return {
    kind: "success",
    artifact: outMatch[1].trim(),
    summary: summaryMatch[1].trim(),
  };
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
