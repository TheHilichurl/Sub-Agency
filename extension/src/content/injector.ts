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

export function formatContextFilesForPrompt(payloads: ContextFilePayload[]): string {
  if (!payloads || payloads.length === 0) return "";
  const decoder = typeof TextDecoder === "function" ? new TextDecoder("utf-8", { fatal: false }) : null;
  const sections: string[] = [];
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
      if (isBinary) continue;
      let text = "";
      if (decoder) {
        text = decoder.decode(bytes);
      } else {
        for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
      }
      sections.push(`<<<FILE path="${item.path}">>>\n${text}\n<<<END_FILE>>>`);
    } catch {
      // ignore malformed payload
    }
  }
  if (sections.length === 0) return "";
  return `[ATTACHED CONTEXT FILES — READ-ONLY SNAPSHOT]\n${sections.join("\n\n")}\n\n`;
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

  const dt = new DataTransferCtor();
  for (const item of payloads) {
    const bytes = base64ToBytes(item.content_base64);
    const fileName = item.path.replace(/\//g, "__");
    const part = new Uint8Array(bytes.byteLength);
    part.set(bytes);
    const file = new FileCtor([part.buffer], fileName, { type: "text/plain" });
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
    return { attachedCount: payloads.length, method: "file_input" };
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
    return { attachedCount: payloads.length, method: "paste_event" };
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
    return { attachedCount: payloads.length, method: "drop_event" };
  }

  return { attachedCount: 0, method: "none" };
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
    // Quill / rich contenteditable editors (Gemini Web)
    let insertedViaExec = false;
    if (typeof win.document?.execCommand === "function") {
      try {
        const sel = win.getSelection?.();
        if (sel) {
          const range = win.document.createRange();
          range.selectNodeContents(input);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        insertedViaExec = win.document.execCommand("insertText", false, promptText);
      } catch {
        insertedViaExec = false;
      }
    }
    if (!insertedViaExec || !(input.textContent ?? "").trim()) {
      if (input.classList.contains("ql-editor") && win.document?.createElement) {
        input.innerHTML = "";
        const p = win.document.createElement("p");
        p.textContent = promptText;
        input.appendChild(p);
      } else {
        input.textContent = promptText;
      }
    }
  }

  if (typeof win.InputEvent === "function") {
    input.dispatchEvent(
      new win.InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: promptText,
      })
    );
    input.dispatchEvent(
      new win.InputEvent("input", {
        bubbles: true,
        inputType: "insertText",
        data: promptText,
      })
    );
  } else {
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
  }
  input.dispatchEvent(new win.Event("change", { bubbles: true }));
  if (typeof win.KeyboardEvent === "function") {
    input.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: " " }));
  }

  // Wait up to 2500ms for Angular/React change detection to mount & enable the Send button
  const deadline = Date.now() + 2500;
  let submitBtn = adapter.getSubmitButton();
  while ((!submitBtn || isButtonDisabled(submitBtn)) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 40));
    submitBtn = adapter.getSubmitButton();
  }

  if (submitBtn && !isButtonDisabled(submitBtn)) {
    submitBtn.click();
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

    const enterDeadline = Date.now() + 1500;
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
