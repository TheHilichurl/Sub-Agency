/**
 * Zero-Render Network Stream Tap (MV3 MAIN world, read-only).
 *
 * Observes Gemini's own `StreamGenerate` HTTP response stream via read-only
 * `response.clone().body.getReader()` (and XHR progress fallback) without
 * modifying any request, cookie, header, or response — 100% Zero-CDP.
 *
 * Delivers raw, uncorrupted candidate[0] text chunks & exact HTTP EOF (`done`)
 * directly to the ISOLATED content script via `window.postMessage`, eliminating
 * DOM reflow latency, Markdown/KaTeX corruption, and mid-render UI freezes.
 */

export interface NetTapEvent {
  __orbitNetTap: true;
  kind: "start" | "chunk" | "done" | "error";
  reqId: number;
  startedAt: number;
  text: string;
  thinkingChars: number;
  bytes: number;
  detail?: string;
}

export interface WrbParseState {
  buffer: string;
  bestText: string;
  thinkingChars: number;
  framesParsed: number;
}

export function createWrbParseState(): WrbParseState {
  return {
    buffer: "",
    bestText: "",
    thinkingChars: 0,
    framesParsed: 0,
  };
}

/**
 * Extract primary candidate[0] text & thinking char count from a parsed Gemini
 * `wrb.fr` inner JSON payload. Always selects candidate[0] only (never merges
 * multiple drafts).
 */
export function extractGeminiCandidateFromPayload(inner: unknown): {
  text: string;
  thinkingChars: number;
} {
  let text = "";
  let thinkingChars = 0;

  if (!Array.isArray(inner)) {
    return { text, thinkingChars };
  }

  // Canonical Gemini Web structure: inner[4] = candidates array, candidates[0] = ["rc_...", [text, ...], ...]
  const candidates = inner[4];
  if (Array.isArray(candidates) && candidates.length > 0 && Array.isArray(candidates[0])) {
    const primary = candidates[0] as unknown[];
    const parts = primary[1];
    if (Array.isArray(parts) && typeof parts[0] === "string") {
      text = parts[0];
    }
    // Gemini 3/4 thought blocks often sit at primary[37] (nested array of thought strings)
    const thoughtSlot = primary[37];
    if (thoughtSlot != null) {
      thinkingChars = measureNestedTextChars(thoughtSlot, 0);
    }
    if (text.length > 0 || thinkingChars > 0) {
      return { text, thinkingChars };
    }
  }

  // Resilient fallback: walk shallowly for the first ["rc_...", [text, ...]] tuple
  const stack: Array<{ node: unknown; depth: number }> = [{ node: inner, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (!Array.isArray(node) || depth > 7) continue;
    if (
      node.length >= 2 &&
      typeof node[0] === "string" &&
      node[0].startsWith("rc_") &&
      Array.isArray(node[1]) &&
      typeof node[1][0] === "string"
    ) {
      text = node[1][0];
      if (node.length > 37 && node[37] != null) {
        thinkingChars = measureNestedTextChars(node[37], 0);
      }
      return { text, thinkingChars };
    }
    for (let i = node.length - 1; i >= 0; i--) {
      if (Array.isArray(node[i])) {
        stack.push({ node: node[i], depth: depth + 1 });
      }
    }
  }

  return { text, thinkingChars };
}

function measureNestedTextChars(node: unknown, depth: number): number {
  if (depth > 6 || node == null) return 0;
  if (typeof node === "string") return node.length;
  if (Array.isArray(node)) {
    let total = 0;
    for (let i = 0; i < node.length; i++) {
      total += measureNestedTextChars(node[i], depth + 1);
    }
    return total;
  }
  return 0;
}

/**
 * Incrementally parse incoming UTF-8 text from Gemini's length-prefixed
 * `)]}'` / `[["wrb.fr", ...]]` streaming response.
 */
export function feedWrbStreamChunk(state: WrbParseState, chunkText: string): boolean {
  if (!chunkText) return false;
  state.buffer += chunkText;

  // Strip XSSI prefix on first frame
  if (state.buffer.startsWith(")]}'")) {
    const nl = state.buffer.indexOf("\n");
    if (nl === -1) return false;
    state.buffer = state.buffer.slice(nl + 1);
  }

  let changed = false;
  const lines = state.buffer.split("\n");
  // Keep the last potentially incomplete line in the buffer
  state.buffer = lines.pop() ?? "";

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^\d+$/.test(line)) continue;
    if (!line.startsWith("[")) continue;
    try {
      const outer = JSON.parse(line);
      if (!Array.isArray(outer)) continue;
      for (const entry of outer) {
        if (!Array.isArray(entry) || entry[0] !== "wrb.fr") continue;
        const innerRaw = entry[2];
        if (typeof innerRaw !== "string" || innerRaw.length < 2) continue;
        let inner: unknown;
        try {
          inner = JSON.parse(innerRaw);
        } catch {
          continue;
        }
        state.framesParsed++;
        const extracted = extractGeminiCandidateFromPayload(inner);
        if (extracted.thinkingChars > state.thinkingChars) {
          state.thinkingChars = extracted.thinkingChars;
          changed = true;
        }
        if (extracted.text.length > 0 && extracted.text !== state.bestText) {
          // Prefer longer or updated candidate[0] text (Gemini sends cumulative snapshots)
          if (extracted.text.length >= state.bestText.length || state.framesParsed > 1) {
            state.bestText = extracted.text;
            changed = true;
          }
        }
      }
    } catch {
      // Incomplete JSON split across lines: re-attach and wait for more bytes
      state.buffer = rawLine + "\n" + state.buffer;
      break;
    }
  }
  return changed;
}

export function flushWrbStream(state: WrbParseState): boolean {
  if (!state.buffer.trim()) return false;
  return feedWrbStreamChunk(state, "\n");
}

function isGeminiStreamUrl(url: string): boolean {
  return (
    url.includes("StreamGenerate") ||
    url.includes("BardFrontendService/") ||
    url.includes("GenerateContent") ||
    url.includes("assistant.lamda")
  );
}

function installMainWorldNetTap(): void {
  const g = globalThis as unknown as Window & {
    __orbitNetTapInstalled?: boolean;
  };
  if (typeof window === "undefined" || g.__orbitNetTapInstalled) return;
  g.__orbitNetTapInstalled = true;

  let nextReqId = 1;
  const post = (ev: NetTapEvent) => {
    try {
      window.postMessage(ev, "*");
    } catch {
      // ignore
    }
  };

  // 1. Read-only wrap of window.fetch using response.clone()
  if (typeof window.fetch === "function") {
    const origFetch = window.fetch.bind(window);
    window.fetch = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : (input as Request)?.url ?? "";
      const promise = origFetch(input, init);
      if (!isGeminiStreamUrl(url)) {
        return promise;
      }

      const reqId = nextReqId++;
      const startedAt = Date.now();
      post({
        __orbitNetTap: true,
        kind: "start",
        reqId,
        startedAt,
        text: "",
        thinkingChars: 0,
        bytes: 0,
      });

      promise
        .then(async (resp) => {
          try {
            const cloned = resp.clone();
            const reader = cloned.body?.getReader();
            if (!reader) {
              const full = await cloned.text();
              const st = createWrbParseState();
              feedWrbStreamChunk(st, full);
              flushWrbStream(st);
              post({
                __orbitNetTap: true,
                kind: "done",
                reqId,
                startedAt,
                text: st.bestText,
                thinkingChars: st.thinkingChars,
                bytes: full.length,
              });
              return;
            }
            const decoder = new TextDecoder("utf-8", { fatal: false });
            const st = createWrbParseState();
            let totalBytes = 0;
            let lastEmitAt = 0;

            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                totalBytes += value.byteLength;
                const decoded = decoder.decode(value, { stream: true });
                const changed = feedWrbStreamChunk(st, decoded);
                const now = Date.now();
                if (changed || now - lastEmitAt >= 600) {
                  lastEmitAt = now;
                  post({
                    __orbitNetTap: true,
                    kind: "chunk",
                    reqId,
                    startedAt,
                    text: st.bestText,
                    thinkingChars: st.thinkingChars,
                    bytes: totalBytes,
                  });
                }
              }
            }
            const tail = decoder.decode();
            if (tail) feedWrbStreamChunk(st, tail);
            flushWrbStream(st);
            post({
              __orbitNetTap: true,
              kind: "done",
              reqId,
              startedAt,
              text: st.bestText,
              thinkingChars: st.thinkingChars,
              bytes: totalBytes,
            });
          } catch (err) {
            post({
              __orbitNetTap: true,
              kind: "error",
              reqId,
              startedAt,
              text: "",
              thinkingChars: 0,
              bytes: 0,
              detail: err instanceof Error ? err.message : String(err),
            });
          }
        })
        .catch(() => {
          // Original caller handles network failures
        });

      return promise;
    };
  }

  // 2. Read-only wrap of XMLHttpRequest (Gemini uses XHR on several BardChatUi builds!)
  if (typeof XMLHttpRequest === "function") {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (
      method: string,
      url: string | URL,
      ...rest: unknown[]
    ): void {
      const urlStr = typeof url === "string" ? url : url.href;
      (this as unknown as { __orbitStreamUrl?: string }).__orbitStreamUrl = isGeminiStreamUrl(urlStr)
        ? urlStr
        : undefined;
      return (origOpen as (...args: unknown[]) => void).apply(this, [method, url, ...rest]);
    };

    XMLHttpRequest.prototype.send = function (body?: Document | XMLHttpRequestBodyInit | null): void {
      const tracked = (this as unknown as { __orbitStreamUrl?: string }).__orbitStreamUrl;
      if (tracked) {
        const reqId = nextReqId++;
        const startedAt = Date.now();
        const st = createWrbParseState();
        let consumed = 0;
        let lastEmitAt = 0;

        post({
          __orbitNetTap: true,
          kind: "start",
          reqId,
          startedAt,
          text: "",
          thinkingChars: 0,
          bytes: 0,
        });

        const ingest = (isFinal: boolean) => {
          try {
            if (this.responseType && this.responseType !== "text") return;
            const full = this.responseText || "";
            if (full.length > consumed) {
              const delta = full.slice(consumed);
              consumed = full.length;
              feedWrbStreamChunk(st, delta);
            }
            if (isFinal) {
              flushWrbStream(st);
              if (st.bestText.length > 0 || st.thinkingChars > 0) {
                post({
                  __orbitNetTap: true,
                  kind: "done",
                  reqId,
                  startedAt,
                  text: st.bestText,
                  thinkingChars: st.thinkingChars,
                  bytes: consumed,
                });
              }
            } else {
              const now = Date.now();
              if ((st.bestText.length > 0 || st.thinkingChars > 0) && now - lastEmitAt >= 450) {
                lastEmitAt = now;
                post({
                  __orbitNetTap: true,
                  kind: "chunk",
                  reqId,
                  startedAt,
                  text: st.bestText,
                  thinkingChars: st.thinkingChars,
                  bytes: consumed,
                });
              }
            }
          } catch {
            // ignore read errors on non-text XHR
          }
        };

        this.addEventListener("progress", () => ingest(false));
        this.addEventListener("readystatechange", () => {
          if (this.readyState === 3) ingest(false);
        });
        this.addEventListener("load", () => ingest(true));
        this.addEventListener("error", () => {
          post({
            __orbitNetTap: true,
            kind: "error",
            reqId,
            startedAt,
            text: st.bestText,
            thinkingChars: st.thinkingChars,
            bytes: consumed,
            detail: "XHR network error",
          });
        });
      }
      return origSend.call(this, body);
    };
  }
}

installMainWorldNetTap();
