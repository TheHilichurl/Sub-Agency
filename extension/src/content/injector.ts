import { ContextFilePayload } from "../shared/protocol";
import { WorkerDomAdapter } from "./domAdapter";

export function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, "");
  if (typeof atob === "function") {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  const table = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const rev = new Int16Array(256).fill(-1);
  for (let i = 0; i < table.length; i++) rev[table.charCodeAt(i)] = i;
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const a = rev[clean.charCodeAt(i)];
    const b = rev[clean.charCodeAt(i + 1)];
    const c = clean[i + 2] === "=" ? 0 : rev[clean.charCodeAt(i + 2)];
    const d = clean[i + 3] === "=" ? 0 : rev[clean.charCodeAt(i + 3)];
    const triple = (a << 18) | (b << 12) | (c << 6) | d;
    bytes.push((triple >> 16) & 0xff);
    if (clean[i + 2] !== "=") bytes.push((triple >> 8) & 0xff);
    if (clean[i + 3] !== "=") bytes.push(triple & 0xff);
  }
  return new Uint8Array(bytes);
}

const MAX_INLINE_FILE_CHARS = 36_000;
const MAX_INLINE_TOTAL_CHARS = 90_000;
const MAX_SINGLE_LINE_CHARS = 2_000;

export function formatContextFilesForPrompt(payloads: ContextFilePayload[]): string {
  if (!payloads || payloads.length === 0) return "";
  const decoder = typeof TextDecoder === "function" ? new TextDecoder("utf-8", { fatal: false }) : null;
  const sections: string[] = [];
  let totalUsed = 0;

  for (const item of payloads) {
    try {
      const bytes = base64ToBytes(item.content_base64);
      // Skip obvious binary payloads (NUL byte in first 512 bytes)
      let isBinary = false;
      const probeLen = Math.min(bytes.length, 512);
      for (let i = 0; i < probeLen; i++) {
        if (bytes[i] === 0) {
          isBinary = true;
          break;
        }
      }
      if (isBinary) {
        sections.push(
          `<<<FILE path="${item.path}" binary="true" bytes="${bytes.length}">>>\n[Binary file attached via browser upload if supported]\n<<<END_FILE>>>`
        );
        continue;
      }
      let text = "";
      if (decoder) {
        text = decoder.decode(bytes);
      } else {
        for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
      }

      const origLen = text.length;
      const remainingBudget = Math.max(0, MAX_INLINE_TOTAL_CHARS - totalUsed);
      const allowedChars = Math.min(MAX_INLINE_FILE_CHARS, remainingBudget);

      if (allowedChars < 512) {
        sections.push(
          `<<<FILE path="${item.path}" truncated="true" chars="${origLen}">>>\n[Omitted to prevent browser freeze — use <read_file path="${item.path}" start_line="1" end_line="200" /> or <grep_search query="..." path="${item.path}" />]\n<<<END_FILE>>>`
        );
        continue;
      }

      let clipped = false;
      // Guard against huge single-line minified files (e.g. .min.lua, 1-line JSON) that freeze Quill editor
      const lines = text.split("\n");
      const safeLines: string[] = [];
      let acc = 0;
      for (let i = 0; i < lines.length; i++) {
        let ln = lines[i];
        if (ln.length > MAX_SINGLE_LINE_CHARS) {
          ln = `${ln.slice(0, MAX_SINGLE_LINE_CHARS)} ... [minified line truncated: ${ln.length} chars]`;
          clipped = true;
        }
        if (acc + ln.length + 1 > allowedChars) {
          clipped = true;
          break;
        }
        safeLines.push(ln);
        acc += ln.length + 1;
      }

      let body = safeLines.join("\n");
      if (clipped) {
        body += `\n... [TRUNCATED: showed ${body.length}/${origLen} chars across ${safeLines.length}/${lines.length} lines. Use <grep_search> or <read_file path="${item.path}" start_line="..." end_line="..." /> to inspect specific sections.]`;
      }
      totalUsed += body.length;
      sections.push(`<<<FILE path="${item.path}">>>\n${body}\n<<<END_FILE>>>`);
    } catch {
      // ignore malformed payload
    }
  }
  if (sections.length === 0) return "";
  return `[ATTACHED CONTEXT FILES — READ-ONLY SNAPSHOT]\n${sections.join("\n\n")}\n\n`;
}

function guessMimeType(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    heic: "image/heic",
    heif: "image/heif",
    pdf: "application/pdf",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ppt: "application/vnd.ms-powerpoint",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    csv: "text/csv",
    tsv: "text/tab-separated-values",
    json: "application/json",
    xml: "application/xml",
    html: "text/html",
    css: "text/css",
    md: "text/markdown",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    ogg: "audio/ogg",
    flac: "audio/flac",
    aac: "audio/aac",
    m4a: "audio/mp4",
    mp4: "video/mp4",
    mov: "video/quicktime",
    webm: "video/webm",
    mpeg: "video/mpeg",
    avi: "video/x-msvideo",
  };
  return map[ext] ?? "text/plain";
}

export function attachContextFiles(
  adapter: WorkerDomAdapter,
  payloads: ContextFilePayload[],
  win: Window & typeof globalThis = globalThis as unknown as Window & typeof globalThis
): { attachedCount: number; method: "file_input" | "paste_event" | "drop_event" | "none" } {
  if (payloads.length === 0) {
    return { attachedCount: 0, method: "none" };
  }

  const FileCtor = win.File;
  const DataTransferCtor = win.DataTransfer;
  if (!FileCtor || !DataTransferCtor) {
    return { attachedCount: 0, method: "none" };
  }

  // Only browser-upload genuine binary/media files (images, PDF, Office, audio, video — max 3 per turn).
  // Text/source files (.ts, .rs, .js, .md, .json, .lua, etc.) are already inlined cleanly by
  // formatContextFilesForPrompt(): uploading them a second time wastes 2x tokens, adds upload latency,
  // hits Gemini's 10-file limit, and enables Send prematurely before Quill syncs the prompt text!
  const isMediaOrBinary = (item: ContextFilePayload): boolean => {
    if (
      /\.(png|jpe?g|webp|gif|bmp|heic|heif|pdf|docx?|xlsx?|pptx?|mp3|wav|ogg|flac|m4a|mp4|webm|mov|avi)$/i.test(
        item.path
      )
    ) {
      return true;
    }
    const bytes = base64ToBytes(item.content_base64);
    const probeLen = Math.min(bytes.length, 256);
    for (let i = 0; i < probeLen; i++) {
      if (bytes[i] === 0) return true;
    }
    return false;
  };
  const uploadCandidates = payloads.filter(isMediaOrBinary).slice(0, 3);
  if (uploadCandidates.length === 0) {
    return { attachedCount: 0, method: "none" };
  }

  const dt = new DataTransferCtor();
  for (const item of uploadCandidates) {
    const bytes = base64ToBytes(item.content_base64);
    const fileName = item.path.split("/").pop() || item.path.replace(/\//g, "__");
    const part = new Uint8Array(bytes.byteLength);
    part.set(bytes);
    const file = new FileCtor([part.buffer], fileName, { type: guessMimeType(item.path) });
    dt.items.add(file);
  }

  const fileInput = adapter.getFileInput();
  if (fileInput) {
    try {
      fileInput.files = dt.files;
    } catch {
      Object.defineProperty(fileInput, "files", {
        value: dt.files,
        configurable: true,
      });
    }
    fileInput.dispatchEvent(new win.Event("change", { bubbles: true }));
    return { attachedCount: uploadCandidates.length, method: "file_input" };
  }

  const inputEl = adapter.getInputElement();
  if (inputEl && typeof win.ClipboardEvent === "function") {
    inputEl.focus();
    const pasteEvt = new win.ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    inputEl.dispatchEvent(pasteEvt);
    return { attachedCount: uploadCandidates.length, method: "paste_event" };
  }

  const dropZone = adapter.getDropZone();
  if (dropZone && typeof win.DragEvent === "function") {
    for (const type of ["dragenter", "dragover", "drop"] as const) {
      const evt = new win.DragEvent(type, {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
      });
      dropZone.dispatchEvent(evt);
    }
    return { attachedCount: uploadCandidates.length, method: "drop_event" };
  }

  return { attachedCount: 0, method: "none" };
}

/**
 * Wait briefly for Gemini's upload UI to finish processing attached binary/media files
 * before submitting the prompt (prevents sending before images/PDFs finish uploading).
 */
export async function waitForUploadReady(
  adapter: WorkerDomAdapter,
  attachedCount: number,
  maxWaitMs = 4500
): Promise<void> {
  if (attachedCount <= 0) return;
  const deadline = Date.now() + Math.min(maxWaitMs, 1200 + attachedCount * 900);
  // Give Gemini's React/Angular upload handler an initial tick to mount progress spinners
  await new Promise((r) => setTimeout(r, 350));
  while (Date.now() < deadline) {
    adapter.tryDismissOnboardingOrConsentDialog?.();
    const doc = adapter.getResponseContainer()?.ownerDocument;
    const uploading = doc?.querySelector(
      '[aria-label*="Uploading" i], [aria-label*="Đang tải lên" i], mat-progress-spinner, [role="progressbar"]'
    );
    const btn = adapter.getSubmitButton();
    const btnReady = !btn || !isButtonDisabled(btn);
    if (!uploading && btnReady) {
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

function isButtonDisabled(btn: HTMLButtonElement): boolean {
  return (
    btn.disabled ||
    btn.getAttribute("aria-disabled") === "true"
  );
}

export async function injectAndSubmitPrompt(
  adapter: WorkerDomAdapter,
  promptText: string,
  win: Window & typeof globalThis = globalThis as unknown as Window & typeof globalThis
): Promise<void> {
  const input = adapter.getInputElement();
  if (!input) {
    throw new Error("DOM_ERROR: prompt input element not found");
  }

  input.focus();

  if (input instanceof win.HTMLTextAreaElement || input instanceof win.HTMLInputElement) {
    input.value = promptText;
  } else {
    // 1. Primary path for normal prompts (<= 16KB): select inside Quill & execCommand("insertText")
    let inserted = false;
    const selectAllInInput = () => {
      try {
        input.focus();
        const sel = win.getSelection?.();
        if (sel && win.document?.createRange) {
          const range = win.document.createRange();
          range.selectNodeContents(input);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } catch {
        // ignore
      }
    };

    if (promptText.length <= 16_384 && typeof win.document?.execCommand === "function") {
      try {
        selectAllInInput();
        inserted = win.document.execCommand("insertText", false, promptText);
        if ((input.textContent ?? "").trim().length < Math.min(promptText.trim().length, 16)) {
          inserted = false;
        }
      } catch {
        inserted = false;
      }
    }

    // 2. Native Quill v2 paste + beforeinput(dataTransfer) path — works even in unfocused/hidden Chrome windows!
    //    NEVER wipe input.innerHTML = "" before pasting (destroys Quill's <p> blot root).
    if (!inserted && typeof win.DataTransfer === "function") {
      try {
        selectAllInInput();
        const dt = new win.DataTransfer();
        dt.setData("text/plain", promptText);
        if (typeof win.InputEvent === "function") {
          input.dispatchEvent(
            new win.InputEvent("beforeinput", {
              bubbles: true,
              cancelable: true,
              inputType: "insertFromPaste",
              data: promptText.length <= 16_384 ? promptText : null,
              dataTransfer: dt,
            })
          );
        }
        if ((input.textContent ?? "").trim().length < Math.min(promptText.trim().length, 16)) {
          if (typeof win.ClipboardEvent === "function") {
            input.dispatchEvent(
              new win.ClipboardEvent("paste", {
                bubbles: true,
                cancelable: true,
                clipboardData: dt,
              })
            );
          }
        }
        if ((input.textContent ?? "").trim().length >= Math.min(promptText.trim().length, 16)) {
          inserted = true;
        }
      } catch {
        inserted = false;
      }
    }

    // 3. Direct .ql-editor <p> TextNode fallback (zero layout freeze on very large prompts) + Quill sync nudge
    if (!inserted || !(input.textContent ?? "").trim()) {
      if (input.classList.contains("ql-editor") && win.document?.createElement) {
        const existingP = input.querySelector("p");
        if (existingP) {
          existingP.textContent = promptText;
          // Remove any extra sibling paragraphs
          for (const child of Array.from(input.children)) {
            if (child !== existingP) child.remove();
          }
        } else {
          input.innerHTML = "";
          const p = win.document.createElement("p");
          p.textContent = promptText;
          input.appendChild(p);
        }
        input.classList.remove("ql-blank");
      } else {
        input.textContent = promptText;
      }
      // Sync Quill's internal Delta / Angular FormControl via beforeinput + execCommand space nudge
      try {
        input.focus();
        const sel = win.getSelection?.();
        if (sel && win.document?.createRange) {
          const range = win.document.createRange();
          range.selectNodeContents(input);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        if (typeof win.InputEvent === "function") {
          input.dispatchEvent(
            new win.InputEvent("beforeinput", {
              bubbles: true,
              cancelable: true,
              inputType: "insertText",
              data: " ",
            })
          );
        }
        if (typeof win.document?.execCommand === "function") {
          win.document.execCommand("insertText", false, " ");
        }
      } catch {
        // ignore
      }
    }
  }

  const eventData = promptText.length > 4096 ? null : promptText;
  if (typeof win.InputEvent === "function") {
    input.dispatchEvent(
      new win.InputEvent("input", {
        bubbles: true,
        inputType: promptText.length > 4096 ? "insertFromPaste" : "insertText",
        data: eventData,
      })
    );
  } else {
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
  }
  input.dispatchEvent(new win.Event("change", { bubbles: true }));
  if (typeof win.KeyboardEvent === "function") {
    input.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: " " }));
  }

  // CRITICAL: Give Quill v2's async MutationObserver + Angular FormControl at least 160ms
  // to ingest our DOM text BEFORE clicking Send! Without this settle pause, when a file
  // attachment already enabled the Send button, clicking at 0ms submits { file, text: "" }!
  await new Promise((r) => setTimeout(r, 160));

  // Wait up to 8000ms for Angular/React change detection to mount & enable the Send button (weak-network safe)
  const deadline = Date.now() + 8000;
  let submitBtn = adapter.getSubmitButton();
  let waitTicks = 0;
  while ((!submitBtn || isButtonDisabled(submitBtn)) && Date.now() < deadline) {
    if (waitTicks % 6 === 0) {
      adapter.tryDismissOnboardingOrConsentDialog?.();
    }
    waitTicks++;
    await new Promise((r) => setTimeout(r, 35));
    submitBtn = adapter.getSubmitButton();
  }

  const promptSubmitted = (): boolean => {
    if (adapter.isStreaming()) return true;
    const cur =
      input instanceof win.HTMLTextAreaElement || input instanceof win.HTMLInputElement
        ? input.value
        : input.textContent ?? "";
    return cur.trim().length === 0;
  };

  const triggerRealisticClick = (btn: HTMLButtonElement): void => {
    const MouseEv = win.MouseEvent ?? win.Event;
    for (const evName of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
      try {
        btn.dispatchEvent(new MouseEv(evName, { bubbles: true, cancelable: true }));
      } catch {
        // ignore synthetic event error
      }
    }
    btn.click();
  };

  if (submitBtn && !isButtonDisabled(submitBtn)) {
    // Attempt 1: realistic pointer/mouse + click sequence
    triggerRealisticClick(submitBtn);
    const verify1 = Date.now() + 400;
    while (Date.now() < verify1) {
      if (promptSubmitted()) return;
      await new Promise((r) => setTimeout(r, 25));
    }

    // Attempt 2: dismiss any late consent dialog, re-sync Angular form state & click refreshed submit button
    if (!promptSubmitted()) {
      if (adapter.tryDismissOnboardingOrConsentDialog?.()) {
        await new Promise((r) => setTimeout(r, 250));
      }
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
      const retryBtn = adapter.getSubmitButton() ?? submitBtn;
      if (retryBtn && !isButtonDisabled(retryBtn)) {
        retryBtn.focus?.();
        triggerRealisticClick(retryBtn);
      }
      const verify2 = Date.now() + 400;
      while (Date.now() < verify2) {
        if (promptSubmitted()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    // Attempt 3: Enter & Ctrl+Enter nudge on the focused editor
    if (!promptSubmitted() && typeof win.KeyboardEvent === "function") {
      input.focus();
      for (const ctrlKey of [false, true]) {
        const enterInit: KeyboardEventInit = {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          ctrlKey,
          bubbles: true,
          cancelable: true,
        };
        input.dispatchEvent(new win.KeyboardEvent("keydown", enterInit));
        input.dispatchEvent(new win.KeyboardEvent("keypress", enterInit));
        input.dispatchEvent(new win.KeyboardEvent("keyup", enterInit));
      }
    }
    return;
  }

  // Fallback: press Enter on the prompt editor (Gemini Web submits on Enter)
  if (typeof win.KeyboardEvent === "function") {
    input.focus();
    const enterInit: KeyboardEventInit = {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
    };
    input.dispatchEvent(new win.KeyboardEvent("keydown", enterInit));
    input.dispatchEvent(new win.KeyboardEvent("keypress", enterInit));
    input.dispatchEvent(new win.KeyboardEvent("keyup", enterInit));

    const enterDeadline = Date.now() + 3500;
    while (Date.now() < enterDeadline) {
      if (adapter.isStreaming()) {
        return;
      }
      const curText =
        input instanceof win.HTMLTextAreaElement || input instanceof win.HTMLInputElement
          ? input.value.trim()
          : (input.textContent ?? "").trim();
      if (curText.length === 0) {
        return;
      }
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  if (!submitBtn) {
    throw new Error("DOM_ERROR: submit button not found");
  }
  throw new Error("DOM_ERROR: submit button remained disabled after prompt injection");
}
