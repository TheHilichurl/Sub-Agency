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
  thinkingText?: string;
  bytes: number;
  endpoint?: string;
  requestUrl?: string;
  modelHeader?: string;
  conversationCtx?: [string, string, string];
  detail?: string;
}

export interface WrbParseState {
  buffer: string;
  bestText: string;
  thinkingChars: number;
  thinkingText: string;
  conversationCtx: [string, string, string] | null;
  framesParsed: number;
}

export function createWrbParseState(): WrbParseState {
  return {
    buffer: "",
    bestText: "",
    thinkingChars: 0,
    thinkingText: "",
    conversationCtx: null,
    framesParsed: 0,
  };
}

/**
 * Extract primary candidate[0] text, thinking char count & thinking text preview
 * from a parsed Gemini `wrb.fr` or double-encoded `batchexecute` RPC payload.
 * Always selects candidate[0] only (never merges multiple drafts).
 */
export function extractGeminiCandidateFromPayload(inner: unknown, parseDepth = 0): {
  text: string;
  thinkingChars: number;
  thinkingText: string;
  conversationCtx: [string, string, string] | null;
} {
  let text = "";
  let thinkingChars = 0;
  let thinkingText = "";
  let conversationCtx: [string, string, string] | null = null;

  if (!Array.isArray(inner)) {
    return { text, thinkingChars, thinkingText, conversationCtx };
  }

  // Extract [conversationId, responseId] from inner[1] = ["c_...", "r_..."]
  let cid = "";
  let rid = "";
  if (Array.isArray(inner[1])) {
    if (typeof inner[1][0] === "string") cid = inner[1][0];
    if (typeof inner[1][1] === "string") rid = inner[1][1];
  }

  // Canonical Gemini Web structure: inner[4] = candidates array, candidates[0] = ["rc_...", [text, ...], ...]
  const candidates = inner[4];
  if (Array.isArray(candidates) && candidates.length > 0 && Array.isArray(candidates[0])) {
    const primary = candidates[0] as unknown[];
    const rcid = typeof primary[0] === "string" ? primary[0] : "";
    if (cid && rid && rcid) {
      conversationCtx = [cid, rid, rcid];
    }
    const parts = primary[1];
    if (Array.isArray(parts) && typeof parts[0] === "string") {
      text = parts[0];
    }
    // Gemini 3/4 thought blocks often sit at primary[37] (nested array of thought strings)
    const thoughtSlot = primary[37];
    if (thoughtSlot != null) {
      thinkingText = collectNestedThoughtText(thoughtSlot, 0);
      thinkingChars = thinkingText.length || measureNestedTextChars(thoughtSlot, 0);
    }
    if (text.length > 0 || thinkingChars > 0) {
      if (!conversationCtx && cid) {
    conversationCtx = [cid, rid, ""];
  }
  return { text, thinkingChars, thinkingText, conversationCtx };
    }
  }

  // Resilient fallback: walk shallowly for ["rc_...", [text, ...]] OR double-encoded JSON strings in Gemini 4 batchexecute
  const stack: Array<{ node: unknown; depth: number }> = [{ node: inner, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > 8 || node == null) continue;
    if (typeof node === "string") {
      if (
        parseDepth < 2 &&
        node.length > 24 &&
        (node.startsWith("[") || node.startsWith("{")) &&
        (node.includes("rc_") || node.includes("blindbox_") || node.includes('"candidates"'))
      ) {
        try {
          const nested = JSON.parse(node);
          const res = extractGeminiCandidateFromPayload(nested, parseDepth + 1);
          if (res.text.length > text.length || res.thinkingChars > thinkingChars) {
            return res;
          }
        } catch {
          // not valid JSON
        }
      }
      continue;
    }
    if (!Array.isArray(node)) continue;
    if (
      node.length >= 2 &&
      typeof node[0] === "string" &&
      node[0].startsWith("rc_") &&
      Array.isArray(node[1]) &&
      typeof node[1][0] === "string"
    ) {
      text = node[1][0];
      if (cid && rid) conversationCtx = [cid, rid, node[0]];
      if (node.length > 37 && node[37] != null) {
        thinkingText = collectNestedThoughtText(node[37], 0);
        thinkingChars = thinkingText.length || measureNestedTextChars(node[37], 0);
      }
      if (!conversationCtx && cid) {
    conversationCtx = [cid, rid, ""];
  }
  return { text, thinkingChars, thinkingText, conversationCtx };
    }
    for (let i = node.length - 1; i >= 0; i--) {
      if (Array.isArray(node[i]) || typeof node[i] === "string") {
        stack.push({ node: node[i], depth: depth + 1 });
      }
    }
  }

  if (!conversationCtx && cid) {
    conversationCtx = [cid, rid, ""];
  }
  return { text, thinkingChars, thinkingText, conversationCtx };
}

function collectNestedThoughtText(node: unknown, depth: number): string {
  if (depth > 6 || node == null) return "";
  if (typeof node === "string") {
    const t = node.trim();
    if (!t || /^rc_[a-z0-9_]+$/i.test(t) || /^https?:\/\//i.test(t)) return "";
    return t;
  }
  if (Array.isArray(node)) {
    const parts: string[] = [];
    for (let i = 0; i < node.length; i++) {
      const sub = collectNestedThoughtText(node[i], depth + 1);
      if (sub) parts.push(sub);
    }
    return parts.join("\n").trim();
  }
  return "";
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
    let line = rawLine.trim();
    if (!line || /^\d+$/.test(line)) continue;
    // Support SSE `data: ...` framing in addition to Google length-prefixed `wrb.fr` frames
    if (line.startsWith("data:")) {
      line = line.slice(5).trim();
      if (!line || line === "[DONE]") continue;
    }
    if (!line.startsWith("[") && !line.startsWith("{")) continue;
    try {
      const outer = JSON.parse(line);
      if (Array.isArray(outer)) {
        let matchedWrb = false;
        for (const entry of outer) {
          if (!Array.isArray(entry) || entry[0] !== "wrb.fr") continue;
          matchedWrb = true;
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
          if (extracted.conversationCtx) {
            const [nc, nr, nrc] = extracted.conversationCtx;
            const prev = state.conversationCtx;
            if (!prev || nrc || prev[0] !== nc || !prev[2]) {
              state.conversationCtx = [nc, nr || (prev?.[1] ?? ""), nrc || (prev?.[0] === nc ? (prev?.[2] ?? "") : "")];
            }
          }
          if (extracted.thinkingText.length > state.thinkingText.length) {
            state.thinkingText = extracted.thinkingText;
            changed = true;
          }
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
        if (!matchedWrb) {
          // Newer Gemini 4 RPC array frame without wrb.fr wrapper
          const direct = extractGeminiCandidateFromPayload(outer);
          if (direct.thinkingText.length > state.thinkingText.length) {
            state.thinkingText = direct.thinkingText;
            changed = true;
          }
          if (direct.thinkingChars > state.thinkingChars) {
            state.thinkingChars = direct.thinkingChars;
            changed = true;
          }
          if (direct.text.length > state.bestText.length) {
            state.bestText = direct.text;
            state.framesParsed++;
            changed = true;
          }
        }
      } else if (outer && typeof outer === "object") {
        // SSE / JSON object frame (e.g. { candidates: [{ content: { parts: [{ text, thought }] } }] })
        const obj = outer as Record<string, unknown>;
        const cands = Array.isArray(obj.candidates) ? obj.candidates : null;
        if (cands && cands.length > 0 && cands[0] && typeof cands[0] === "object") {
          const c0 = cands[0] as Record<string, unknown>;
          const content = c0.content as Record<string, unknown> | undefined;
          const parts = Array.isArray(content?.parts) ? content!.parts : [];
          let chunkTxt = "";
          let chunkThought = "";
          for (const p of parts) {
            if (!p || typeof p !== "object") continue;
            const po = p as Record<string, unknown>;
            if (typeof po.text === "string") {
              if (po.thought === true) chunkThought += po.text;
              else chunkTxt += po.text;
            }
          }
          if (chunkThought) {
            state.thinkingText = chunkThought.startsWith(state.thinkingText)
              ? chunkThought
              : state.thinkingText + chunkThought;
            state.thinkingChars = Math.max(state.thinkingChars, state.thinkingText.length);
            changed = true;
          }
          if (chunkTxt) {
            state.bestText = chunkTxt.startsWith(state.bestText)
              ? chunkTxt
              : state.bestText + chunkTxt;
            state.framesParsed++;
            changed = true;
          }
        } else if (obj.data && typeof obj.data === "object") {
          // v3.6.5 Gemini 4 executeGraphqlStream JSON payload support
          const gqlTexts: string[] = [];
          const walkGql = (node: unknown, depth: number) => {
            if (depth > 8 || !node) return;
            if (Array.isArray(node)) {
              for (const item of node) walkGql(item, depth + 1);
              return;
            }
            if (typeof node === "object") {
              const rec = node as Record<string, unknown>;
              for (const key of ["text", "markdown", "responseText", "delta", "content"]) {
                const v = rec[key];
                if (typeof v === "string" && v.length > 0 && !v.startsWith("http")) {
                  gqlTexts.push(v);
                }
              }
              for (const v of Object.values(rec)) {
                if (v && typeof v === "object") walkGql(v, depth + 1);
              }
            }
          };
          walkGql(obj.data, 0);
          if (gqlTexts.length > 0) {
            const longest = gqlTexts.reduce((a, b) => (b.length > a.length ? b : a), "");
            if (longest.length > state.bestText.length) {
              state.bestText = longest;
              state.framesParsed++;
              changed = true;
            }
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

function isGeminiStreamUrl(url: string, method?: string): boolean {
  if (!url) return false;
  const low = url.toLowerCase();
  // Always skip telemetry, logging, beacons, session pings, file upload RPCs, and static assets
  if (
    low.includes("play.google.com/log") ||
    low.includes("processsession") ||
    low.includes("processfile") ||
    low.includes("uploadfile") ||
    low.includes("logimpressions") ||
    low.includes("batchlog") ||
    low.includes("checkconnection") ||
    low.includes("telemetry") ||
    low.includes("cspreport") ||
    low.includes("generate_204") ||
    low.includes("analytics") ||
    low.includes("metrics") ||
    low.includes("/log?") ||
    low.includes("favicon")
  ) {
    return false;
  }
  if (
    url.includes("StreamGenerate") ||
    url.includes("BardFrontendService/") ||
    url.includes("GenerateContent") ||
    url.includes("executeGraphqlStream") ||
    url.includes("assistant.lamda") ||
    url.includes("batchexecute") ||
    url.includes("BardChatUi/data/")
  ) {
    return true;
  }
  return false;
}

function shortEndpointTag(url: string): string {
  try {
    const clean = url.split("?")[0];
    const parts = clean.split("/").filter(Boolean);
    return (parts[parts.length - 1] ?? "rpc").slice(0, 22);
  } catch {
    return "rpc";
  }
}

const NET_TAP_VERSION = "1.0.3";

function installMainWorldNetTap(): void {
  const g = globalThis as unknown as Window & {
    __orbitNetTapInstalled?: boolean;
    __orbitNetTapVersion?: string;
    __orbitOrigFetch?: typeof window.fetch;
    __orbitOrigXhrOpen?: typeof XMLHttpRequest.prototype.open;
    __orbitOrigXhrSend?: typeof XMLHttpRequest.prototype.send;
    __orbitOrigXhrSetHeader?: typeof XMLHttpRequest.prototype.setRequestHeader;
  };
  if (typeof window === "undefined" || g.__orbitNetTapVersion === NET_TAP_VERSION) return;
  g.__orbitNetTapInstalled = true;
  g.__orbitNetTapVersion = NET_TAP_VERSION;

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
    const origFetch = g.__orbitOrigFetch ?? window.fetch.bind(window);
    g.__orbitOrigFetch = origFetch;
    window.fetch = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : (input as Request)?.url ?? "";
      const method =
        init?.method ?? (input && typeof input === "object" && "method" in input ? String((input as Request).method) : "GET");
      const promise = origFetch(input, init);
      if (!isGeminiStreamUrl(url, method)) {
        return promise;
      }

      const reqId = nextReqId++;
      const startedAt = Date.now();
      const endpoint = shortEndpointTag(url);
      let modelHeader: string | undefined;
      try {
        const hdrs = init?.headers ?? (input && typeof input === "object" && "headers" in input ? (input as Request).headers : undefined);
        const matchModelHdr = (k: string): boolean => {
          const lk = k.toLowerCase();
          return lk === "x-goog-ext-525001261-jspb" || (lk.startsWith("x-goog-ext-") && lk.endsWith("-jspb"));
        };
        if (hdrs instanceof Headers) {
          modelHeader = hdrs.get("x-goog-ext-525001261-jspb") ?? undefined;
          if (!modelHeader) {
            hdrs.forEach((v, k) => {
              if (!modelHeader && matchModelHdr(k) && v) modelHeader = v;
            });
          }
        } else if (Array.isArray(hdrs)) {
          const exact = hdrs.find(([k]) => String(k).toLowerCase() === "x-goog-ext-525001261-jspb");
          const anyExt = exact ?? hdrs.find(([k]) => matchModelHdr(String(k)));
          if (anyExt) modelHeader = String(anyExt[1]);
        } else if (hdrs && typeof hdrs === "object") {
          for (const [k, v] of Object.entries(hdrs)) {
            if (typeof v === "string" && matchModelHdr(k)) {
              modelHeader = v;
              if (k.toLowerCase() === "x-goog-ext-525001261-jspb") break;
            }
          }
        }
      } catch {
        // ignore header inspect errors
      }
      const isGenEndpoint = /StreamGenerate|GenerateContent|executeGraphqlStream/i.test(url);
      post({
        __orbitNetTap: true,
        kind: "start",
        reqId,
        startedAt,
        text: "",
        thinkingChars: 0,
        bytes: 0,
        endpoint,
        requestUrl: url.includes("StreamGenerate") ? url.split("?")[0] : undefined,
        modelHeader: isGenEndpoint ? modelHeader : undefined,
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
                thinkingText: st.thinkingText.slice(0, 1200),
                bytes: full.length,
                conversationCtx: st.conversationCtx ?? undefined,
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
                    thinkingText: st.thinkingText.slice(0, 1200),
                    bytes: totalBytes,
                    endpoint,
                    conversationCtx: st.conversationCtx ?? undefined,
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
              thinkingText: st.thinkingText.slice(0, 1200),
              bytes: totalBytes,
              endpoint,
              conversationCtx: st.conversationCtx ?? undefined,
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
    const origOpen = g.__orbitOrigXhrOpen ?? XMLHttpRequest.prototype.open;
    const origSend = g.__orbitOrigXhrSend ?? XMLHttpRequest.prototype.send;
    const origSetHeader = g.__orbitOrigXhrSetHeader ?? XMLHttpRequest.prototype.setRequestHeader;
    g.__orbitOrigXhrOpen = origOpen;
    g.__orbitOrigXhrSend = origSend;
    g.__orbitOrigXhrSetHeader = origSetHeader;

    XMLHttpRequest.prototype.open = function (
      method: string,
      url: string | URL,
      ...rest: unknown[]
    ): void {
      const urlStr = typeof url === "string" ? url : url.href;
      const self = this as unknown as { __orbitStreamUrl?: string; __orbitModelHeader?: string };
      self.__orbitStreamUrl = isGeminiStreamUrl(urlStr, method) ? urlStr : undefined;
      self.__orbitModelHeader = undefined;
      return (origOpen as (...args: unknown[]) => void).apply(this, [method, url, ...rest]);
    };

    XMLHttpRequest.prototype.setRequestHeader = function (name: string, value: string): void {
      const lk = String(name).toLowerCase();
      if (lk === "x-goog-ext-525001261-jspb" || (lk.startsWith("x-goog-ext-") && lk.endsWith("-jspb"))) {
        const self = this as unknown as { __orbitModelHeader?: string };
        if (lk === "x-goog-ext-525001261-jspb" || !self.__orbitModelHeader) {
          self.__orbitModelHeader = String(value);
        }
      }
      return origSetHeader.call(this, name, value);
    };

    XMLHttpRequest.prototype.send = function (body?: Document | XMLHttpRequestBodyInit | null): void {
      const self = this as unknown as { __orbitStreamUrl?: string; __orbitModelHeader?: string };
      const tracked = self.__orbitStreamUrl;
      if (tracked) {
        const reqId = nextReqId++;
        const startedAt = Date.now();
        const endpoint = shortEndpointTag(tracked);
        const st = createWrbParseState();
        let consumed = 0;
        let lastEmitAt = 0;

        const isXhrGenEndpoint = /StreamGenerate|GenerateContent|executeGraphqlStream/i.test(tracked);
        post({
          __orbitNetTap: true,
          kind: "start",
          reqId,
          startedAt,
          text: "",
          thinkingChars: 0,
          bytes: 0,
          endpoint,
          requestUrl: tracked.includes("StreamGenerate") ? tracked.split("?")[0] : undefined,
          modelHeader: isXhrGenEndpoint ? self.__orbitModelHeader : undefined,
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
                  thinkingText: st.thinkingText.slice(0, 1200),
                  bytes: consumed,
                  endpoint,
                  conversationCtx: st.conversationCtx ?? undefined,
                });
              }
            } else {
              const now = Date.now();
              if ((st.bestText.length > 0 || st.thinkingChars > 0) && (lastEmitAt === 0 || now - lastEmitAt >= 60)) {
                lastEmitAt = now;
                post({
                  __orbitNetTap: true,
                  kind: "chunk",
                  reqId,
                  startedAt,
                  text: st.bestText,
                  thinkingChars: st.thinkingChars,
                  thinkingText: st.thinkingText.slice(0, 1200),
                  bytes: consumed,
                  endpoint,
                  conversationCtx: st.conversationCtx ?? undefined,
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
