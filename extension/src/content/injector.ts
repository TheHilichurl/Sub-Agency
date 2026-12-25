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

const MAX_INLINE_FILE_CHARS = 100_000;
const MAX_INLINE_TOTAL_CHARS = 160_000;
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
        const note = isUploadableMediaPayload(item)
          ? "[Media/document file attached via browser upload]"
          : `[Raw binary file on disk (${bytes.length} bytes) — NOT browser-uploaded; inspect via local <run_script> / <run_cmd> if needed]`;
        sections.push(
          `<<<FILE path="${item.path}" binary="true" bytes="${bytes.length}">>>\n${note}\n<<<END_FILE>>>`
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

export function isUploadableMediaPayload(item: ContextFilePayload): boolean {
  return /\.(png|jpe?g|webp|gif|bmp|heic|heif|pdf|docx?|xlsx?|pptx?|mp3|wav|ogg|flac|m4a|mp4|webm|mov|avi)$/i.test(
    item.path
  );
}

export function isBinaryOrMediaPayload(item: ContextFilePayload): boolean {
  if (isUploadableMediaPayload(item)) {
    return true;
  }
  const bytes = base64ToBytes(item.content_base64);
  const probeLen = Math.min(bytes.length, 256);
  for (let i = 0; i < probeLen; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

/**
 * Only genuine uploadable media/document attachments (images, PDF, Office, audio, video)
 * should trigger browser-tab upload and bypass Zero-DOM Fast Lane.
 * Stray raw binary files (.bin, .exe, .dat) must NEVER kill Zero-DOM or stall Gemini's uploader!
 */
export function hasBinaryMediaPayloads(payloads?: ContextFilePayload[]): boolean {
  if (!payloads || payloads.length === 0) return false;
  return payloads.some(isUploadableMediaPayload);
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
  // Deduplicate by filename AND skip any file already mounted in Gemini's composer preview chips
  // so retries NEVER double-attach 2 PDFs into 4 spinning placeholders!
  const doc = adapter.getInputElement()?.ownerDocument ?? win.document;
  const existingPreviewText = (
    doc?.querySelector("input-area-v2, .input-area-container, uploader-file-preview, .file-preview-container")?.textContent ?? ""
  ).toLowerCase();
  const seenNames = new Set<string>();
  const uploadCandidates: ContextFilePayload[] = [];
  for (const item of payloads) {
    if (!isUploadableMediaPayload(item)) continue;
    const fileName = (item.path.split("/").pop() || item.path.replace(/\//g, "__")).trim();
    const key = fileName.toLowerCase();
    if (seenNames.has(key)) continue;
    if (existingPreviewText && fileName.length >= 3 && existingPreviewText.includes(key)) {
      seenNames.add(key);
      continue;
    }
    seenNames.add(key);
    uploadCandidates.push(item);
    if (uploadCandidates.length >= 3) break;
  }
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
 * v1.1.3 Large-Payload Auto-Attachment:
 * Packages oversized DOM tool outputs (>28KB) as a clean .txt file attachment via DataTransfer
 * so Gemini's Quill .ql-editor never silently drops huge follow-up payloads.
 */
export function attachTextAsFile(
  adapter: WorkerDomAdapter,
  fileName: string,
  textContent: string,
  win: Window & typeof globalThis = globalThis as unknown as Window & typeof globalThis
): { attached: boolean; method: "file_input" | "paste_event" | "drop_event" | "none" } {
  const FileCtor = win.File;
  const DataTransferCtor = win.DataTransfer;
  if (!FileCtor || !DataTransferCtor || !textContent) {
    return { attached: false, method: "none" };
  }

  let dt: DataTransfer;
  try {
    dt = new DataTransferCtor();
    const file = new FileCtor([textContent], fileName, { type: "text/plain" });
    dt.items.add(file);
  } catch {
    return { attached: false, method: "none" };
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
    return { attached: true, method: "file_input" };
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
    return { attached: true, method: "paste_event" };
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
    return { attached: true, method: "drop_event" };
  }

  return { attached: false, method: "none" };
}

/**
 * Wait for Gemini's upload UI to finish processing attached binary/media files
 * before submitting the prompt (supports up to 180s on slow networks for heavy PDFs/media).
 * Reports live progress so VS Code displays "Uploading N file(s)… (Xs)" instead of hanging silently.
 */
export async function waitForUploadReady(
  adapter: WorkerDomAdapter,
  attachedCount: number,
  maxWaitMs = 180_000,
  onProgress?: (label: string) => void
): Promise<boolean> {
  if (attachedCount <= 0) return true;
  const startedAt = Date.now();
  const deadline = startedAt + maxWaitMs;
  let lastReportAt = 0;
  onProgress?.(`Uploading ${attachedCount} file(s)…`);
  // Give Gemini's React/Angular upload handler an initial tick to mount progress spinners
  await new Promise((r) => setTimeout(r, 450));
  while (Date.now() < deadline) {
    adapter.tryDismissOnboardingOrConsentDialog?.();
    const doc = adapter.getResponseContainer()?.ownerDocument ?? adapter.getInputElement()?.ownerDocument;
    const composerRoot =
      doc?.querySelector("input-area-v2, .input-area-container, form") ?? doc;
    // NOTE: Before prompt text is typed, Gemini's Send button may still be disabled solely due
    // to empty input — so upload completion is determined by upload progress indicators clearing!
    const uploading = composerRoot?.querySelector(
      '[aria-label*="Uploading" i], [aria-label*="Đang tải lên" i], [aria-label*="Loading" i], [aria-busy="true"], mat-progress-spinner, mat-progress-bar, [role="progressbar"], .loading-spinner, .upload-spinner'
    );
    if (!uploading) {
      return true;
    }
    const now = Date.now();
    if (onProgress && now - lastReportAt >= 2_500) {
      lastReportAt = now;
      const sec = Math.max(1, Math.round((now - startedAt) / 1000));
      onProgress(`Uploading ${attachedCount} file(s)… (${sec}s)`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function isButtonDisabled(btn: HTMLButtonElement): boolean {
  const cls = typeof btn.className === "string" ? btn.className : "";
  return (
    Boolean(btn.disabled) ||
    btn.getAttribute("aria-disabled") === "true" ||
    /(?:^|\s|--|_)disabled(?:\s|$|--)/i.test(cls)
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

  // Clear any lingering CDK menu backdrop before focusing so Angular focus-trap never blocks execCommand/paste!
  const preBackdrop = input.ownerDocument?.querySelector<HTMLElement>(".cdk-overlay-backdrop");
  if (preBackdrop) {
    try {
      preBackdrop.click();
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 70));
  }

  input.focus();

  if (input instanceof win.HTMLTextAreaElement || input instanceof win.HTMLInputElement) {
    const proto =
      input instanceof win.HTMLTextAreaElement
        ? win.HTMLTextAreaElement?.prototype
        : win.HTMLInputElement?.prototype;
    const nativeSetter = proto
      ? Object.getOwnPropertyDescriptor(proto, "value")?.set
      : undefined;
    if (nativeSetter) {
      nativeSetter.call(input, promptText);
    } else {
      input.value = promptText;
    }
    const tracker = (input as unknown as { _valueTracker?: { setValue?: (v: string) => void } })
      ._valueTracker;
    if (tracker && typeof tracker.setValue === "function") {
      tracker.setValue("");
    }
  } else {
    // Rich contenteditable editors: Gemini Quill (.ql-editor) & Claude ProseMirror (.ProseMirror).
    let inserted = false;
    const isProseMirror =
      input.classList.contains("ProseMirror") ||
      (input.getAttribute("data-testid") ?? "").includes("chat-input");
    const isReactStyleXEditor =
      !isProseMirror &&
      !input.classList.contains("ql-editor") &&
      (input.getAttribute("contenteditable") === "true" ||
        input.getAttribute("role") === "textbox");
    const minExpectedLen = Math.min(promptText.trim().length, 16);
    const matchesInsertedLen = () => {
      const curLen = (input.textContent ?? "").trim().length;
      return curLen >= minExpectedLen && curLen <= promptText.length + 128;
    };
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

    // 1a. For Claude ProseMirror, Gemini 4 React/StyleX/Lexical editors (multi-line / >500 chars),
    //     and large Quill prompts (>12KB): synthetic ClipboardEvent("paste") updates editor internal
    //     state reliably in hidden tabs without execCommand truncation or .txt ProcessFile upload stalls.
    const preferPasteFirst =
      isProseMirror ||
      (isReactStyleXEditor && (promptText.length > 500 || promptText.includes("\n"))) ||
      (input.classList.contains("ql-editor") && promptText.length > 12_000);
    if (
      preferPasteFirst &&
      typeof win.ClipboardEvent === "function" &&
      typeof win.DataTransfer === "function"
    ) {
      try {
        selectAllInInput();
        const dt = new win.DataTransfer();
        dt.setData("text/plain", promptText);
        const pasteEv = new win.ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
        input.dispatchEvent(pasteEv);
        inserted = matchesInsertedLen();
      } catch {
        inserted = false;
      }
    }

    // 1b. Primary path for normal prompts (<= 24KB): clear existing text & execCommand("insertText")
    if (!inserted && promptText.length <= 24_000 && typeof win.document?.execCommand === "function") {
      try {
        selectAllInInput();
        inserted = win.document.execCommand("insertText", false, promptText);
        if (!matchesInsertedLen()) {
          inserted = false;
        }
      } catch {
        inserted = false;
      }
    }

    // 1c. Secondary Quill/Rich-Editor paste fallback when execCommand was blocked (e.g. hidden tab / post-menu focus):
    //     Keeps Quill Delta & Angular FormControl synchronized so Send button mounts (avoids btn=null mic fallback!).
    if (
      !inserted &&
      !preferPasteFirst &&
      typeof win.ClipboardEvent === "function" &&
      typeof win.DataTransfer === "function"
    ) {
      try {
        selectAllInInput();
        const dt = new win.DataTransfer();
        dt.setData("text/plain", promptText);
        const pasteEv = new win.ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
        input.dispatchEvent(pasteEv);
        inserted = matchesInsertedLen();
      } catch {
        inserted = false;
      }
    }

    // 2. Direct <p> paragraph / DOM fallback when browser blocked synthetic paste & execCommand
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
      } else if (isProseMirror && win.document?.createElement) {
        input.innerHTML = "";
        const lines = promptText.split(/\r?\n/);
        for (const line of lines) {
          const p = win.document.createElement("p");
          if (line.length > 0) {
            p.textContent = line;
          } else {
            p.appendChild(win.document.createElement("br"));
          }
          input.appendChild(p);
        }
        input.classList.remove("is-empty", "is-editor-empty");
      } else {
        input.textContent = promptText;
      }
      // Sync editor internal state (Quill Delta / ProseMirror view) via lightweight beforeinput nudge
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
              inputType: isProseMirror ? "insertFromPaste" : "insertText",
              data: isProseMirror ? (promptText.length > 4096 ? null : promptText) : " ",
            })
          );
        }
        if (!isProseMirror && typeof win.document?.execCommand === "function") {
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

  // CRITICAL: Give Quill v2's async MutationObserver + Angular FormControl ~120ms
  // to ingest our DOM text BEFORE clicking Send! Without this settle pause, when a file
  // attachment already enabled the Send button, clicking at 0ms submits { file, text: "" }!
  await new Promise((r) => setTimeout(r, 120));

  // Wait up to 8000ms for Angular/React change detection to mount & enable the Send button (weak-network safe).
  // Actively re-nudge Quill/Angular once at ~600ms and ~1800ms if Send is still missing/disabled while text is
  // in the editor (prevents 8-second silent waits + raw Enter fallback on Classic Angular hidden tabs!).
  const waitBtnStart = Date.now();
  const deadline = waitBtnStart + 8000;
  let submitBtn = adapter.getSubmitButton();
  let waitTicks = 0;
  let nudgeCount = 0;
  while ((!submitBtn || isButtonDisabled(submitBtn)) && Date.now() < deadline) {
    if (adapter.isStreaming()) {
      return;
    }
    if (waitTicks % 6 === 0) {
      adapter.tryDismissOnboardingOrConsentDialog?.();
    }
    const elapsedWait = Date.now() - waitBtnStart;
    if (
      (nudgeCount === 0 && elapsedWait >= 600) ||
      (nudgeCount === 1 && elapsedWait >= 1800)
    ) {
      nudgeCount++;
      try {
        const curVal =
          input instanceof win.HTMLTextAreaElement || input instanceof win.HTMLInputElement
            ? input.value
            : input.textContent ?? "";
        if (curVal.trim().length > 0) {
          input.focus();
          if (
            !(input instanceof win.HTMLTextAreaElement || input instanceof win.HTMLInputElement) &&
            typeof win.InputEvent === "function"
          ) {
            input.dispatchEvent(
              new win.InputEvent("input", {
                bubbles: true,
                inputType: "insertText",
                data: " ",
              })
            );
          } else {
            input.dispatchEvent(new win.Event("input", { bubbles: true }));
          }
          input.dispatchEvent(new win.Event("change", { bubbles: true }));
        }
      } catch {
        // ignore nudge error
      }
    }
    waitTicks++;
    await new Promise((r) => setTimeout(r, 35));
    submitBtn = adapter.getSubmitButton();
  }

  const isLikelyStopButton = (btn: HTMLButtonElement): boolean => {
    if (btn.classList.contains("stop")) return true;
    if (btn.querySelector('mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"]')) {
      return true;
    }
    const meta = (
      (btn.getAttribute("aria-label") ?? "") +
      " " +
      (btn.getAttribute("mattooltip") ?? "") +
      " " +
      (btn.getAttribute("data-testid") ?? "") +
      " " +
      (btn.getAttribute("data-test-id") ?? "") +
      " " +
      (btn.className ?? "")
    ).toLowerCase();
    return /\b(stop|dừng|ngừng|cancel|abort)\b/i.test(meta);
  };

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

  if (submitBtn && !isButtonDisabled(submitBtn) && !isLikelyStopButton(submitBtn)) {
    // Clear any stray menu backdrop that could swallow pointer clicks on the Send button
    const strayBackdrop = submitBtn.ownerDocument?.querySelector<HTMLElement>(".cdk-overlay-backdrop");
    if (strayBackdrop) {
      try {
        strayBackdrop.click();
      } catch {
        // ignore
      }
    }
    // Attempt 1: realistic pointer/mouse + click sequence
    triggerRealisticClick(submitBtn);
    const verify1 = Date.now() + 480;
    while (Date.now() < verify1) {
      if (promptSubmitted()) return;
      await new Promise((r) => setTimeout(r, 60));
    }

    // Attempt 2: dismiss any late consent dialog, re-sync Angular form state & click ONLY a fresh non-stop submit button
    if (!promptSubmitted()) {
      if (adapter.tryDismissOnboardingOrConsentDialog?.()) {
        await new Promise((r) => setTimeout(r, 200));
      }
      if (promptSubmitted()) return;
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
      const retryBtn = adapter.getSubmitButton();
      // CRITICAL: NEVER fall back to `?? submitBtn`! Gemini mutates the same `<button>` in-place into
      // the Stop button once streaming starts, so clicking a stale `submitBtn` reference aborts the answer!
      if (
        retryBtn &&
        !isButtonDisabled(retryBtn) &&
        !isLikelyStopButton(retryBtn) &&
        !adapter.isStreaming()
      ) {
        retryBtn.focus?.();
        triggerRealisticClick(retryBtn);
      }
      const verify2 = Date.now() + 420;
      while (Date.now() < verify2) {
        if (promptSubmitted()) return;
        await new Promise((r) => setTimeout(r, 70));
      }
    }

    // Attempt 3: Enter & Ctrl+Enter nudge on the focused editor (strictly skipped if already submitted/streaming)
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
