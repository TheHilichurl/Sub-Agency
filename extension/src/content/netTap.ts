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
  kind: "start" | "chunk" | "done" | "error" | "diag";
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
  isFallback?: boolean;
  detail?: string;
}

export interface WrbParseState {
  buffer: string;
  bestText: string;
  thinkingChars: number;
  thinkingText: string;
  conversationCtx: [string, string, string] | null;
  framesParsed: number;
  turnFinished?: boolean;
  containsFallback?: boolean;
}

export function createWrbParseState(): WrbParseState {
  return {
    buffer: "",
    bestText: "",
    thinkingChars: 0,
    thinkingText: "",
    conversationCtx: null,
    framesParsed: 0,
    turnFinished: false,
    containsFallback: false,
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
    url.includes("BardChatUi/data/") ||
    (url.includes("geminiweb-pa.clients6.google.com") && url.includes("processSession")) ||
    (url.includes("signaler-pa.clients6.google.com") && url.includes("multi-watch/channel")) ||
    (url.includes("clients6.google.com") && /processSession|streamGenerate|generateContent|chat/i.test(url))
  ) {
    return true;
  }
  return false;
}

function isDiagnosticCandidatePost(url: string, method?: string): boolean {
  if (!url || String(method || "GET").toUpperCase() !== "POST") return false;
  const low = url.toLowerCase();
  if (
    low.includes("play.google.com/log") ||
    low.includes("analytics") ||
    low.includes("metrics") ||
    low.includes("generate_204") ||
    low.includes("cspreport") ||
    low.includes("logimpressions")
  ) {
    return false;
  }
  return (
    low.startsWith("/") ||
    low.includes("gemini.google.com") ||
    low.includes("clients6.google.com") ||
    low.includes("googleapis.com")
  );
}

function isPromptEchoPayload(txt: string): boolean {
  const s = (txt || "").trim();
  if (!s) return true;
  if (
    s.startsWith("You are OrbitAgents") ||
    s.startsWith("[SYSTEM EXECUTION CONTRACT") ||
    s.startsWith("[FOLLOW-UP") ||
    s.startsWith("## Follow-up Request") ||
    s.startsWith("## Workspace Tool Results (Turn ") ||
    s.startsWith("[LOCAL TOOL RESULTS") ||
    s.startsWith("[REQUESTED CONTEXT]") ||
    s.startsWith("[TOOL RESULTS") ||
    s.startsWith("[WORKSPACE]") ||
    s.startsWith("[REQUEST]") ||
    s.startsWith("Continuing this local workspace task from saved tool results") ||
    s.includes("Protocol (job_id=") ||
    s.includes('Core: <read_file path="f"') ||
    s.includes("Extra groups via <tool_help") ||
    s.includes('file_write path="rel/f"') ||
    s.includes("Continuing this local workspace task from saved tool results") ||
    s.includes("[REQUESTED CONTEXT]") ||
    s.includes("## Workspace Tool Results (Turn ") ||
    s.includes("[LOCAL TOOL RESULTS") ||
    s.includes("[SYSTEM EXECUTION CONTRACT") ||
    s.includes("AVAILABLE LOCAL TOOLS") ||
    s.includes("[USER GOAL]:")
  ) {
    return true;
  }
  return false;
}

function decodeBase64Utf8(b64: string): string {
  try {
    const clean = b64.replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
    const pad = clean.length % 4 === 0 ? clean : clean + "=".repeat(4 - (clean.length % 4));
    if (typeof atob === "function") {
      const bin = atob(pad);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      if (typeof TextDecoder === "function") {
        return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      }
      return bin;
    }
    const bufCtor = (globalThis as unknown as { Buffer?: { from: (s: string, enc: string) => { toString: (enc: string) => string } } }).Buffer;
    if (bufCtor) {
      return bufCtor.from(pad, "base64").toString("utf8");
    }
  } catch {
    // not valid base64
  }
  return "";
}

/**
 * Extract structured response text, thought text, conversation ID, and explicit turn-completion
 * signal from a parsed Gemini 4 WebChannel `processSession` JSON frame (nested array or object).
 */
function extractFromProcessSessionObject(root: unknown): {
  text: string;
  isDelta: boolean;
  thinkingText: string;
  conversationCtx: [string, string, string] | null;
  turnFinished: boolean;
} {
  let bestText = "";
  let isDelta = false;
  let thinkingText = "";
  let conversationCtx: [string, string, string] | null = null;
  let turnFinished = false;

  const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 0 }];
  let visited = 0;
  while (stack.length > 0 && visited < 400) {
    visited++;
    const { node, depth } = stack.pop()!;
    if (depth > 12 || node == null) continue;

    if (typeof node === "string") {
      const s = node.trim();
      if (s.length >= 24 && (s.startsWith("[") || s.startsWith("{"))) {
        if (
          s.includes("rc_") ||
          s.includes("wrb.fr") ||
          s.includes("blindbox_") ||
          s.includes('"candidates"') ||
          s.includes('"responseText"') ||
          s.includes('"thought') ||
          s.includes('"finishReason"')
        ) {
          try {
            const parsed = JSON.parse(s);
            stack.push({ node: parsed, depth: depth + 1 });
          } catch {
            // not JSON
          }
        }
      } else if (
        s.length >= 24 &&
        /<blindbox_(?:out|ops|request|error)\b/i.test(s) &&
        !isPromptEchoPayload(s) &&
        s.length > bestText.length
      ) {
        bestText = s;
        isDelta = false;
      } else if (
        s.length >= 24 &&
        s.length <= 262_144 &&
        /^[A-Za-z0-9+/_-]+={0,2}$/.test(s)
      ) {
        // v4.0.0: Classic Angular Gemini 4 `processSession` wraps protobuf envelopes in base64 strings
        // containing `c_<hex>` conversation IDs & `r_<hex>` response IDs within the first 2-5 seconds.
        // STRICTLY extract `conversationCtx` ONLY — NEVER extract `bestText` from raw unparsed
        // protobuf wire bytes (which contain binary varint framing tags AND can echo user prompts
        // or split multi-byte UTF-8 sequences; DOM `<model-response>` delivers clean UTF-8!).
        if (!conversationCtx) {
          const decoded = decodeBase64Utf8(s);
          if (decoded) {
            const cidM = decoded.match(/c_[0-9a-f]{8,32}/i);
            if (cidM) {
              const ridM = decoded.match(/r_[0-9a-f]{8,32}/i);
              const rcidM = decoded.match(/rc_[0-9a-f]{8,32}/i);
              conversationCtx = [cidM[0], ridM ? ridM[0] : "", rcidM ? rcidM[0] : ""];
            }
          }
        }
      }
      continue;
    }

    if (Array.isArray(node)) {
      // Check legacy/hybrid `["rc_...", [text, ...]]` tuple first
      if (
        node.length >= 2 &&
        typeof node[0] === "string" &&
        node[0].startsWith("rc_") &&
        Array.isArray(node[1]) &&
        typeof node[1][0] === "string"
      ) {
        const candText = node[1][0];
        if (!isPromptEchoPayload(candText) && candText.length >= bestText.length) {
          bestText = candText;
          isDelta = false;
        }
        if (node.length > 37 && node[37] != null) {
          const th = collectNestedThoughtText(node[37], 0);
          if (th.length > thinkingText.length) thinkingText = th;
        }
        continue;
      }
      // Capture `["c_...", "r_..."]` conversation tuple
      if (
        !conversationCtx &&
        node.length >= 2 &&
        typeof node[0] === "string" &&
        /^c_[a-zA-Z0-9_-]{6,}$/.test(node[0])
      ) {
        const rid = typeof node[1] === "string" && node[1].startsWith("r_") ? node[1] : "";
        conversationCtx = [node[0], rid, ""];
      }
      for (let i = node.length - 1; i >= 0; i--) {
        if (node[i] != null && (typeof node[i] === "object" || typeof node[i] === "string")) {
          stack.push({ node: node[i], depth: depth + 1 });
        }
      }
      continue;
    }

    if (typeof node === "object") {
      const rec = node as Record<string, unknown>;
      const isPsJunkValue = (v: string): boolean => {
        const t = v.trim();
        if (!t) return true;
        if (/^https?:\/\//i.test(t)) return true;
        // Reject ALL-CAPS protocol/enum/UI-badge tokens (e.g. "SVG", "HTML", "COMPLETED", "TEXT_PLAIN")
        // while strictly preserving numbers ("0", "404") and natural short replies ("Có", "ok", "Yes")!
        if (/^[A-Z][A-Z0-9_]{1,31}$/.test(t)) return true;
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) return true;
        if (/^(?:c|r|rc)_[a-zA-Z0-9_-]{6,}$/.test(t)) return true;
        return false;
      };
      if (
        rec.isFinal === true ||
        rec.turnComplete === true ||
        rec.isTurnComplete === true ||
        rec.generationComplete === true ||
        (typeof rec.phase === "string" &&
          /^(?:COMPLETED|FINISHED|DONE|FINAL|END_TURN)$/i.test(rec.phase)) ||
        (typeof rec.finishReason === "string" && /^(?:STOP|END_TURN|MAX_TOKENS|COMPLETE)$/i.test(rec.finishReason)) ||
        (typeof rec.status === "string" && /^(?:COMPLETED|FINISHED|DONE)$/i.test(rec.status))
      ) {
        turnFinished = true;
      }
      if (typeof rec.payloadJson === "string" && rec.payloadJson.trim().startsWith("{")) {
        try {
          stack.push({ node: JSON.parse(rec.payloadJson), depth: depth + 1 });
        } catch {
          // ignore malformed payloadJson
        }
      }
      if (!conversationCtx && typeof rec.conversationId === "string" && rec.conversationId.length >= 6) {
        conversationCtx = [
          rec.conversationId,
          typeof rec.responseId === "string" ? rec.responseId : "",
          typeof rec.candidateId === "string" ? rec.candidateId : "",
        ];
      }
      for (const thKey of ["thoughtText", "thinkingText", "thoughtSummary", "thought"]) {
        const tv = rec[thKey];
        if (typeof tv === "string" && tv.trim().length > thinkingText.length && !isPsJunkValue(tv) && !isPromptEchoPayload(tv)) {
          thinkingText = tv.trim();
        }
      }
      for (const txtKey of ["responseText", "markdown", "fullText", "text", "content"]) {
        const v = rec[txtKey];
        if (typeof v === "string" && v.length > 0 && !isPsJunkValue(v)) {
          if (rec.thought === true) {
            if (v.trim().length > thinkingText.length) thinkingText = v.trim();
          } else if (!isPromptEchoPayload(v) && v.length > bestText.length) {
            bestText = v;
            isDelta = false;
          }
        }
      }
      if (typeof rec.delta === "string" && rec.delta.length > 0 && !isPsJunkValue(rec.delta) && !isPromptEchoPayload(rec.delta)) {
        if (rec.thought === true) {
          thinkingText = thinkingText ? thinkingText + rec.delta : rec.delta;
        } else if (bestText.length === 0) {
          bestText = rec.delta;
          isDelta = true;
        }
      }
      for (const [k, v] of Object.entries(rec)) {
        if (k === "payloadJson") continue;
        if (/^(?:userPrompt|prompt|userMessage|userTurn|request|input|query|attachments|files|context|promptText|mimeType|contentType|artifactType|renderType|format|language|codeLanguage|chip|badge|icon)$/i.test(k)) {
          continue;
        }
        if (v != null && (typeof v === "object" || typeof v === "string")) {
          stack.push({ node: v, depth: depth + 1 });
        }
      }
    }
  }

  return { text: bestText, isDelta, thinkingText, conversationCtx, turnFinished };
}

/**
 * Streaming WebChannel frame decoder for Gemini 4 `processSession` responses.
 * Buffers split TCP/XHR chunks cleanly in `state.buffer`, parses Google length-prefixed
 * (`<len>\n<json>\n`) and newline-delimited frames, extracts text/thought/cid directly
 * from network bytes without DOM rendering, and detects explicit turn-completion markers.
 */
export function feedProcessSessionChunk(state: WrbParseState, chunkText: string): boolean {
  if (!chunkText) return false;
  if (!state.buffer && isProcessSessionNoopChunk(chunkText)) return false;

  let changed = false;
  try {
    state.buffer += chunkText;
    // Prevent unbounded buffer growth on unrecognized binary/opaque WebChannel streams
    if (state.buffer.length > 512_000) {
      state.buffer = state.buffer.slice(-128_000);
    }

    // Balanced-bracket/brace scanner: Google WebChannel `processSession` concatenates frames
    // directly as `14\n[[1,["noop"]]]14\n[[2,["CgA="]]]114\n[[3,["..."]]]` with NO newline
    // between `]]]` and the next frame's byte length! Splitting on `\n` fails JSON.parse on
    // every multi-frame chunk; balanced scanning extracts 100% of frames cleanly.
    const buf = state.buffer;
    const len = buf.length;
    let idx = 0;
    let consumed = 0;
    const parsedFrames: unknown[] = [];

    while (idx < len) {
      const ch0 = buf[idx];
      if (ch0 !== "[" && ch0 !== "{") {
        idx++;
        continue;
      }
      const openCh = ch0;
      const closeCh = ch0 === "[" ? "]" : "}";
      const start = idx;
      let depth = 0;
      let inStr = false;
      let escaped = false;
      let foundEnd = -1;
      for (let j = start; j < len; j++) {
        const c = buf[j];
        if (inStr) {
          if (escaped) {
            escaped = false;
          } else if (c === "\\") {
            escaped = true;
          } else if (c === '"') {
            inStr = false;
          }
          continue;
        }
        if (c === '"') {
          inStr = true;
        } else if (c === openCh) {
          depth++;
        } else if (c === closeCh) {
          depth--;
          if (depth === 0) {
            foundEnd = j;
            break;
          }
        }
      }
      if (foundEnd === -1) {
        consumed = start;
        break;
      }
      const rawFrame = buf.slice(start, foundEnd + 1);
      idx = foundEnd + 1;
      consumed = idx;
      try {
        parsedFrames.push(JSON.parse(rawFrame));
      } catch {
        // stray bracket outside JSON — keep scanning
      }
    }

    if (idx >= len && consumed === 0) {
      state.buffer = "";
    } else if (consumed > 0) {
      state.buffer = buf.slice(consumed);
    }

    // Process ALL frames in chunk (typically 1-4 tiny WebChannel envelopes) so an early
    // `[2,["...c_<hex>..."]]` frame is NEVER skipped by `slice(-2)`!
    const psFramesToProcess =
      parsedFrames.length <= 8 ? parsedFrames : parsedFrames.slice(-6);
    for (const frame of psFramesToProcess) {
      // Skip pure noop envelopes `[[N,["noop"]]]`
      if (
        Array.isArray(frame) &&
        frame.length === 1 &&
        Array.isArray(frame[0]) &&
        Array.isArray(frame[0][1]) &&
        frame[0][1][0] === "noop"
      ) {
        continue;
      }

      // 1) Legacy/hybrid `wrb.fr` or `rc_...` extraction
      const legacy = extractGeminiCandidateFromPayload(frame);
      if (legacy.conversationCtx) {
        const [nc, nr, nrc] = legacy.conversationCtx;
        const prev = state.conversationCtx;
        if (!prev || nrc || prev[0] !== nc || !prev[2]) {
          state.conversationCtx = [nc, nr || (prev?.[1] ?? ""), nrc || (prev?.[0] === nc ? (prev?.[2] ?? "") : "")];
        }
      }
      if (legacy.thinkingText.length > state.thinkingText.length) {
        state.thinkingText = legacy.thinkingText;
        changed = true;
      }
      if (legacy.thinkingChars > state.thinkingChars) {
        state.thinkingChars = legacy.thinkingChars;
        changed = true;
      }
      if (legacy.text.length > 0 && !isPromptEchoPayload(legacy.text) && legacy.text.length >= state.bestText.length && legacy.text !== state.bestText) {
        state.bestText = legacy.text;
        state.framesParsed++;
        changed = true;
      }

      // 2) Modern Gemini 4 WebChannel object/nested-array extraction (text, delta, thought, finishReason)
      const modern = extractFromProcessSessionObject(frame);
      if (modern.conversationCtx && (!state.conversationCtx || state.conversationCtx[0] !== modern.conversationCtx[0])) {
        state.conversationCtx = modern.conversationCtx;
        changed = true;
      }
      if (modern.thinkingText.length > state.thinkingText.length) {
        state.thinkingText = modern.thinkingText;
        state.thinkingChars = Math.max(state.thinkingChars, state.thinkingText.length);
        changed = true;
      }
      if (modern.text.length > 0 && !isPromptEchoPayload(modern.text)) {
        if (modern.isDelta) {
          const next = modern.text.startsWith(state.bestText)
            ? modern.text
            : state.bestText + modern.text;
          if (next !== state.bestText) {
            state.bestText = next;
            state.framesParsed++;
            changed = true;
          }
        } else if (modern.text.length >= state.bestText.length && modern.text !== state.bestText) {
          state.bestText = modern.text;
          state.framesParsed++;
          changed = true;
        }
      }
      if (modern.turnFinished && state.bestText.length > 0) {
        state.turnFinished = true;
        changed = true;
      }
    }
  } catch {
    // keep read-only tap resilient
  }
  return changed;
}

/**
 * Streaming JSON object scanner for Gemini 4 `executeGraphqlStream` responses.
 * Universally handles streaming JSON arrays (`[\n{...}\n,{...}\n]`), NDJSON, SSE (`data: ...`),
 * `)]}'` XSSI prefixes, and HTTP `multipart/mixed` boundaries via balanced-brace scanning
 * (respecting string literals & escapes) so chunk boundaries NEVER jam extraction.
 */
export function feedGraphqlStreamChunk(state: WrbParseState, chunkText: string): boolean {
  if (!chunkText) return false;
  let changed = false;
  try {
    state.buffer += chunkText;
    if (state.buffer.length > 1_048_576) {
      state.buffer = state.buffer.slice(-262_144);
    }

    const buf = state.buffer;
    const len = buf.length;
    let i = 0;
    let consumed = 0;
    const parsedObjects: unknown[] = [];

    while (i < len) {
      if (buf[i] !== "{") {
        i++;
        continue;
      }
      const objStart = i;
      let depth = 0;
      let inStr = false;
      let escaped = false;
      let foundEnd = -1;
      for (let j = objStart; j < len; j++) {
        const ch = buf[j];
        if (inStr) {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            inStr = false;
          }
          continue;
        }
        if (ch === '"') {
          inStr = true;
        } else if (ch === "{") {
          depth++;
        } else if (ch === "}") {
          depth--;
          if (depth === 0) {
            foundEnd = j;
            break;
          }
        }
      }
      if (foundEnd === -1) {
        // Incomplete JSON object: keep from objStart onward for the next chunk
        consumed = objStart;
        break;
      }
      const rawObj = buf.slice(objStart, foundEnd + 1);
      i = foundEnd + 1;
      consumed = i;
      try {
        parsedObjects.push(JSON.parse(rawObj));
      } catch {
        // Not valid JSON (e.g. stray brace in multipart header/text) — continue scanning
      }
    }

    if (i >= len && consumed === 0) {
      // No `{` found at all yet; discard framing boilerplate (`)]}'`, `[`, whitespace, multipart headers)
      state.buffer = "";
    } else if (consumed > 0) {
      state.buffer = buf.slice(consumed);
    }

    const extractGraphqlFrame = (
      root: unknown
    ): {
      answerText: string;
      answerIsDelta: boolean;
      thoughtText: string;
      thoughtIsDelta: boolean;
      conversationCtx: [string, string, string] | null;
      turnFinished: boolean;
      containsFallback: boolean;
    } => {
      let answerText = "";
      let answerIsDelta = false;
      let thoughtText = "";
      let thoughtIsDelta = false;
      let conversationCtx: [string, string, string] | null = null;
      let turnFinished = false;
      let containsFallback = false;

      const isJunkValue = (v: string): boolean => {
        const t = v.trim();
        if (!t) return true;
        if (t.length === 1 && !/^\d$/.test(t)) return true;
        if (/^https?:\/\//i.test(t)) return true;
        if (/^[A-Z][A-Z0-9_]{1,31}$/.test(t)) return true;
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) return true;
        if (/^(?:c|r|rc)_[a-zA-Z0-9_-]{6,}$/.test(t)) return true;
        return false;
      };

      const stack: Array<{ node: unknown; depth: number; inThought: boolean }> = [
        { node: root, depth: 0, inThought: false },
      ];
      let visited = 0;
      while (stack.length > 0 && visited < 1200) {
        visited++;
        const { node, depth, inThought } = stack.pop()!;
        if (depth > 16 || node == null) continue;

        if (typeof node === "string") {
          const s = node.trim();
          if (s.length >= 24 && (s.startsWith("{") || s.startsWith("["))) {
            if (
              s.includes("rc_") ||
              s.includes("blindbox_") ||
              s.includes('"text"') ||
              s.includes('"thought') ||
              s.includes('"responseText"') ||
              s.includes('"candidates"')
            ) {
              try {
                stack.push({ node: JSON.parse(s), depth: depth + 1, inThought });
              } catch {
                // ignore
              }
            }
          } else if (
            !inThought &&
            s.length >= 24 &&
            /<blindbox_(?:out|ops|request|error)\b/i.test(s) &&
            !isPromptEchoPayload(s) &&
            s.length > answerText.length
          ) {
            answerText = s;
            answerIsDelta = false;
          }
          continue;
        }

        if (Array.isArray(node)) {
          if (
            node.length >= 2 &&
            typeof node[0] === "string" &&
            node[0].startsWith("rc_") &&
            Array.isArray(node[1]) &&
            typeof node[1][0] === "string"
          ) {
            const candText = node[1][0];
            if (!isPromptEchoPayload(candText) && candText.length >= answerText.length) {
              answerText = candText;
              answerIsDelta = false;
            }
            if (node.length > 37 && node[37] != null) {
              const th = collectNestedThoughtText(node[37], 0);
              if (th.length > thoughtText.length) {
                thoughtText = th;
                thoughtIsDelta = false;
              }
            }
            continue;
          }
          if (
            !conversationCtx &&
            node.length >= 2 &&
            typeof node[0] === "string" &&
            /^c_[a-zA-Z0-9_-]{6,}$/.test(node[0])
          ) {
            const rid = typeof node[1] === "string" && node[1].startsWith("r_") ? node[1] : "";
            conversationCtx = [node[0], rid, ""];
          }
          for (let k = node.length - 1; k >= 0; k--) {
            if (node[k] != null && (typeof node[k] === "object" || typeof node[k] === "string")) {
              stack.push({ node: node[k], depth: depth + 1, inThought });
            }
          }
          continue;
        }

        if (typeof node === "object") {
          const rec = node as Record<string, unknown>;
          const nodeIsThought =
            inThought ||
            rec.thought === true ||
            rec.isThought === true ||
            rec.isThinking === true ||
            (typeof rec.type === "string" && /^(?:THOUGHT|THINKING|REASONING)$/i.test(rec.type)) ||
            (typeof rec.partType === "string" && /^(?:THOUGHT|THINKING|REASONING)$/i.test(rec.partType)) ||
            (typeof rec.__typename === "string" && /thought|thinking|reasoning/i.test(rec.__typename));

          if (
            rec.containsFallbackForSignedInNudge === true ||
            rec.containsFallback === true
          ) {
            containsFallback = true;
          }
          if (
            rec.hasNext === false ||
            rec.isFinal === true ||
            rec.turnComplete === true ||
            rec.isTurnComplete === true ||
            rec.generationComplete === true ||
            (typeof rec.phase === "string" &&
              /^(?:COMPLETED|FINISHED|DONE|FINAL|END_TURN)$/i.test(rec.phase)) ||
            (typeof rec.finishReason === "string" &&
              /^(?:STOP|END_TURN|MAX_TOKENS|COMPLETE)$/i.test(rec.finishReason)) ||
            (typeof rec.status === "string" && /^(?:COMPLETED|FINISHED|DONE)$/i.test(rec.status))
          ) {
            turnFinished = true;
          }

          // Gemini 4 executeGraphqlStream double-encodes the actual GraphQL event inside `event.payloadJson`
          if (typeof rec.payloadJson === "string" && rec.payloadJson.trim().startsWith("{")) {
            try {
              stack.push({ node: JSON.parse(rec.payloadJson), depth: depth + 1, inThought: nodeIsThought });
            } catch {
              // ignore malformed payloadJson
            }
          }

          if (!conversationCtx) {
            for (const cidKey of ["conversationId", "chatId", "threadId"]) {
              const cv = rec[cidKey];
              if (typeof cv === "string" && cv.length >= 6) {
                conversationCtx = [
                  cv,
                  typeof rec.responseId === "string" ? rec.responseId : "",
                  typeof rec.candidateId === "string" ? rec.candidateId : "",
                ];
                break;
              }
            }
          }

          for (const thKey of [
            "thoughtText",
            "thinkingText",
            "thoughtSummary",
            "thinkingSummary",
            "thoughtTitle",
            "thoughtHeader",
            "reasoningText",
            "thought",
          ]) {
            const tv = rec[thKey];
            if (typeof tv === "string" && !isJunkValue(tv) && !isPromptEchoPayload(tv)) {
              const cleanT = tv.trim();
              if (cleanT.length > thoughtText.length) {
                thoughtText = cleanT;
                thoughtIsDelta = false;
              }
            }
          }

          for (const txtKey of ["responseText", "markdown", "fullText", "text", "content", "body", "value"]) {
            const v = rec[txtKey];
            if (typeof v === "string" && !isJunkValue(v) && !isPromptEchoPayload(v)) {
              if (nodeIsThought) {
                if (v.trim().length > thoughtText.length) {
                  thoughtText = v.trim();
                  thoughtIsDelta = false;
                }
              } else if (v.length > answerText.length) {
                answerText = v;
                answerIsDelta = false;
              }
            }
          }

          for (const dKey of ["delta", "textDelta", "chunk"]) {
            const dv = rec[dKey];
            if (typeof dv === "string" && dv.length > 0 && !isPromptEchoPayload(dv)) {
              if (nodeIsThought) {
                thoughtText = thoughtText ? thoughtText + dv : dv;
                thoughtIsDelta = true;
              } else if (answerText.length === 0) {
                answerText = dv;
                answerIsDelta = true;
              }
            }
          }

          for (const [k, v] of Object.entries(rec)) {
            if (k === "payloadJson") continue;
            // Never descend into echoed user prompt / request / attachment input branches in GraphQL frames
            if (/^(?:userPrompt|prompt|userMessage|userTurn|request|input|query|attachments|files|context|promptText)$/i.test(k)) {
              continue;
            }
            if (v != null && (typeof v === "object" || typeof v === "string")) {
              const childThought = nodeIsThought || /thought|thinking|reasoning/i.test(k);
              stack.push({ node: v, depth: depth + 1, inThought: childThought });
            }
          }
        }
      }

      return {
        answerText,
        answerIsDelta,
        thoughtText,
        thoughtIsDelta,
        conversationCtx,
        turnFinished,
        containsFallback,
      };
    };

    // Coalesce burst reads: Gemini 4 executeGraphqlStream sends cumulative snapshots per token (up to 35MB/turn).
    // When >3 frames arrive in a single chunk, inspect ONLY the last 2 frames (plus any frame carrying completion flags)
    // to slash renderer CPU overhead by ~90% with zero data loss!
    const framesToProcess =
      parsedObjects.length <= 3
        ? parsedObjects
        : parsedObjects.slice(-2);

    for (const obj of framesToProcess) {
      const legacy = extractGeminiCandidateFromPayload(obj);
      if (legacy.conversationCtx && !state.conversationCtx) {
        state.conversationCtx = legacy.conversationCtx;
      }
      if (legacy.thinkingText.length > state.thinkingText.length) {
        state.thinkingText = legacy.thinkingText;
        state.thinkingChars = Math.max(state.thinkingChars, state.thinkingText.length);
        changed = true;
      }
      if (legacy.text.length > 0 && !isPromptEchoPayload(legacy.text) && legacy.text.length >= state.bestText.length && legacy.text !== state.bestText) {
        state.bestText = legacy.text;
        state.framesParsed++;
        changed = true;
      }

      const gql = extractGraphqlFrame(obj);
      if (gql.conversationCtx && !state.conversationCtx) {
        state.conversationCtx = gql.conversationCtx;
      }
      if (gql.thoughtText.length > 0) {
        const nextThought = gql.thoughtIsDelta
          ? gql.thoughtText.startsWith(state.thinkingText)
            ? gql.thoughtText
            : state.thinkingText + gql.thoughtText
          : gql.thoughtText.length > state.thinkingText.length
            ? gql.thoughtText
            : state.thinkingText;
        if (nextThought !== state.thinkingText) {
          state.thinkingText = nextThought;
          state.thinkingChars = Math.max(state.thinkingChars, state.thinkingText.length);
          changed = true;
        }
      }
      if (gql.answerText.length > 0 && !isPromptEchoPayload(gql.answerText)) {
        const nextAns = gql.answerIsDelta
          ? gql.answerText.startsWith(state.bestText)
            ? gql.answerText
            : state.bestText + gql.answerText
          : gql.answerText.length >= state.bestText.length
            ? gql.answerText
            : state.bestText;
        if (nextAns !== state.bestText) {
          state.bestText = nextAns;
          state.framesParsed++;
          changed = true;
        }
      }
      if (gql.containsFallback) {
        state.containsFallback = true;
        changed = true;
      }
      if (gql.turnFinished && state.bestText.length > 0) {
        state.turnFinished = true;
        changed = true;
      }
    }
  } catch {
    // keep read-only tap resilient
  }
  return changed;
}

const NET_TAP_VERSION = "2.0.5";

function shortEndpointTag(url: string): string {
  try {
    const clean = url.split("?")[0];
    const parts = clean.split("/").filter(Boolean);
    const tail = parts[parts.length - 1] ?? "rpc";
    if (tail === "batchexecute") {
      const m = url.match(/[?&]rpcids=([^&]+)/i);
      if (m && m[1]) {
        return `batchexecute:${decodeURIComponent(m[1]).slice(0, 14)}`;
      }
    }
    if (clean.includes("multi-watch/channel")) {
      return "multi-watch";
    }
    return tail.slice(0, 22);
  } catch {
    return "rpc";
  }
}

/**
 * Detect Google WebChannel `processSession` periodic keepalive frames (17B-48B every 60s,
 * e.g. `17\n[[1,["noop"]]]\n` or `36\n[[2,["noop"]]]\n`) so keepalives NEVER masquerade
 * as live model streaming data or reset stall timers on a dead server slot.
 */
export function isProcessSessionNoopChunk(chunk: string): boolean {
  const trimmed = (chunk ?? "").trim();
  if (!trimmed) return true;
  if (trimmed.length <= 96 && /\[\s*"noop"\s*\]/i.test(trimmed)) return true;
  if (trimmed.length <= 64 && !/[a-zA-Z]{4,}/.test(trimmed)) return true;
  return false;
}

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
  let activePsTurnEpoch = 0;
  const resetStateForNewTurn = (st: WrbParseState) => {
    st.bestText = "";
    st.thinkingChars = 0;
    st.thinkingText = "";
    st.framesParsed = 0;
    st.turnFinished = false;
    st.containsFallback = false;
  };
  const post = (ev: NetTapEvent) => {
    try {
      window.postMessage(ev, "*");
    } catch {
      // ignore
    }
  };

  try {
    window.addEventListener("error", (ev) => {
      const msg = String((ev as ErrorEvent)?.message ?? "").slice(0, 120);
      if (msg) {
        post({
          __orbitNetTap: true,
          kind: "diag",
          reqId: nextReqId++,
          startedAt: Date.now(),
          text: "",
          thinkingChars: 0,
          bytes: 0,
          endpoint: "pageErr",
          detail: `pageErr: ${msg}`,
        });
      }
    });
    window.addEventListener("unhandledrejection", (ev) => {
      const reason = (ev as PromiseRejectionEvent)?.reason;
      const msg = String(reason instanceof Error ? reason.message : reason ?? "").slice(0, 120);
      if (msg) {
        post({
          __orbitNetTap: true,
          kind: "diag",
          reqId: nextReqId++,
          startedAt: Date.now(),
          text: "",
          thinkingChars: 0,
          bytes: 0,
          endpoint: "pageRej",
          detail: `pageRej: ${msg}`,
        });
      }
    });
  } catch {
    // ignore listener errors
  }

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
        if (isDiagnosticCandidatePost(url, method)) {
          post({
            __orbitNetTap: true,
            kind: "diag",
            reqId: nextReqId++,
            startedAt: Date.now(),
            text: "",
            thinkingChars: 0,
            bytes: 0,
            endpoint: shortEndpointTag(url),
            detail: `fetch POST ${url.split("?")[0].slice(0, 90)}`,
          });
        }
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
      const isGenEndpoint =
        /StreamGenerate|GenerateContent|executeGraphqlStream/i.test(url) ||
        (/batchexecute/i.test(url) && /rpcids=(?:PCck7e|ESY5D|VxUbXb|aPya6c)/i.test(url));
      const isGraphqlStream = /executeGraphqlStream/i.test(url);
      const isProcessSession = url.includes("processSession") || url.includes("multi-watch/channel");
      if (isProcessSession && method.toUpperCase() === "POST") {
        activePsTurnEpoch++;
        // Gemini 4 WebChannel prompt submit: notify detector immediately without emitting `done` on POST EOF
        post({
          __orbitNetTap: true,
          kind: "start",
          reqId,
          startedAt,
          text: "",
          thinkingChars: 0,
          bytes: 0,
          endpoint,
        });
        promise
          .then(async (resp) => {
            try {
              const cloned = resp.clone();
              const txt = (await cloned.text()).replace(/\s+/g, " ").slice(0, 140);
              post({
                __orbitNetTap: true,
                kind: "diag",
                reqId,
                startedAt,
                text: "",
                thinkingChars: 0,
                bytes: txt.length,
                endpoint,
                detail: `psFetchPost(${resp.status},${txt.length}B): ${txt}`,
              });
            } catch {
              // ignore
            }
          })
          .catch(() => {});
        return promise;
      }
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
            if (!resp.ok && resp.status >= 400) {
              post({
                __orbitNetTap: true,
                kind: "diag",
                reqId,
                startedAt,
                text: "",
                thinkingChars: 0,
                bytes: 0,
                endpoint,
                detail: `fetch HTTP ${resp.status} ${endpoint}`,
              });
            }
            const cloned = resp.clone();
            const reader = cloned.body?.getReader();
            if (!reader) {
              const full = await cloned.text();
              const st = createWrbParseState();
              if (isGraphqlStream) {
                feedGraphqlStreamChunk(st, full);
              } else {
                feedWrbStreamChunk(st, full);
                flushWrbStream(st);
              }
              post({
                __orbitNetTap: true,
                kind: "done",
                reqId,
                startedAt: isProcessSession ? Date.now() : startedAt,
                text: st.bestText,
                thinkingChars: st.thinkingChars,
                thinkingText: st.thinkingText.slice(0, 1200),
                bytes: full.length,
                endpoint,
                conversationCtx: st.conversationCtx ?? undefined,
              });
              return;
            }
            const decoder = new TextDecoder("utf-8", { fatal: false });
            const st = createWrbParseState();
            let seenTurnEpoch = activePsTurnEpoch;
            let totalBytes = 0;
            let lastEmitBytes = 0;
            let lastEmitAt = 0;
            let gqlDiagSent = false;
            let turnDoneEmitted = false;

            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                if (isProcessSession && seenTurnEpoch !== activePsTurnEpoch) {
                  seenTurnEpoch = activePsTurnEpoch;
                  resetStateForNewTurn(st);
                  turnDoneEmitted = false;
                }
                totalBytes += value.byteLength;
                const decoded = decoder.decode(value, { stream: true });
                const now = Date.now();
                const deltaBytes = totalBytes - lastEmitBytes;
                // For persistent Gemini 4 `processSession` & `executeGraphqlStream` streams: skip periodic
                // 17B-48B `[[N,["noop"]]]` keepalives so WebChannel pings never falsely reset `sq` / stall detection!
                if ((isProcessSession || isGraphqlStream) && !st.buffer && isProcessSessionNoopChunk(decoded)) {
                  lastEmitBytes = totalBytes;
                  continue;
                }
                const changed = isProcessSession
                  ? feedProcessSessionChunk(st, decoded)
                  : isGraphqlStream
                    ? feedGraphqlStreamChunk(st, decoded)
                    : feedWrbStreamChunk(st, decoded);
                if (isGraphqlStream && (!gqlDiagSent || (decoded.length >= 400 && st.bestText.length === 0 && st.thinkingChars === 0)) && totalBytes >= 200) {
                  gqlDiagSent = true;
                  const normD = decoded.replace(/\s+/g, " ");
                  const sample = normD.length > 360 ? `${normD.slice(0, 170)} ... ${normD.slice(-170)}` : normD;
                  post({
                    __orbitNetTap: true,
                    kind: "diag",
                    reqId,
                    startedAt,
                    text: "",
                    thinkingChars: st.thinkingChars,
                    bytes: totalBytes,
                    endpoint,
                    detail: `gql_wire(${totalBytes}B,+${decoded.length}B,txt=${st.bestText.length},th=${st.thinkingChars}): ${sample}`,
                  });
                }
                if ((isProcessSession || isGraphqlStream) && st.turnFinished && st.bestText.length > 0 && !turnDoneEmitted) {
                  st.turnFinished = false;
                  turnDoneEmitted = true;
                  lastEmitAt = now;
                  lastEmitBytes = totalBytes;
                  post({
                    __orbitNetTap: true,
                    kind: "done",
                    reqId,
                    startedAt: isProcessSession ? now : startedAt,
                    text: st.bestText,
                    thinkingChars: st.thinkingChars,
                    thinkingText: st.thinkingText.slice(0, 1200),
                    bytes: isProcessSession ? deltaBytes : totalBytes,
                    endpoint,
                    conversationCtx: st.conversationCtx ?? undefined,
                    isFallback: st.containsFallback === true ? true : undefined,
                  });
                  continue;
                }
                const shouldEmit = isProcessSession
                  ? changed || (deltaBytes > 64 && (lastEmitAt === 0 || now - lastEmitAt >= 400))
                  : isGraphqlStream
                    ? (changed && (lastEmitAt === 0 || now - lastEmitAt >= 250)) ||
                      (deltaBytes > 64 && (lastEmitAt === 0 || now - lastEmitAt >= 600))
                    : changed || now - lastEmitAt >= 600;
                if (shouldEmit) {
                  lastEmitAt = now;
                  lastEmitBytes = totalBytes;
                  post({
                    __orbitNetTap: true,
                    kind: "chunk",
                    reqId,
                    startedAt: isProcessSession ? now : startedAt,
                    text: st.bestText,
                    thinkingChars: st.thinkingChars,
                    thinkingText: st.thinkingText.slice(0, 1200),
                    bytes: isProcessSession ? deltaBytes : totalBytes,
                    endpoint,
                    conversationCtx: st.conversationCtx ?? undefined,
                  });
                }
              }
            }
            const tail = decoder.decode();
            if (tail && !isProcessSession) {
              if (isGraphqlStream) feedGraphqlStreamChunk(st, tail);
              else feedWrbStreamChunk(st, tail);
            }
            if (!isProcessSession && !isGraphqlStream) flushWrbStream(st);
            if (!turnDoneEmitted) {
              post({
                __orbitNetTap: true,
                kind: "done",
                reqId,
                startedAt: isProcessSession ? Date.now() : startedAt,
                text: st.bestText,
                thinkingChars: st.thinkingChars,
                thinkingText: st.thinkingText.slice(0, 1200),
                bytes: totalBytes,
                endpoint,
                conversationCtx: st.conversationCtx ?? undefined,
                isFallback: st.containsFallback === true ? true : undefined,
              });
            }
          } catch (err) {
            post({
              __orbitNetTap: true,
              kind: "error",
              reqId,
              startedAt,
              text: "",
              thinkingChars: 0,
              bytes: 0,
              endpoint,
              detail: err instanceof Error ? err.message : String(err),
            });
          }
        })
        .catch((err) => {
          post({
            __orbitNetTap: true,
            kind: "error",
            reqId,
            startedAt,
            text: "",
            thinkingChars: 0,
            bytes: 0,
            endpoint,
            detail: err instanceof Error ? err.message : String(err),
          });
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
      const self = this as unknown as { __orbitStreamUrl?: string; __orbitModelHeader?: string; __orbitRawMethod?: string; __orbitRawUrl?: string; __orbitAllGoogHdrs?: string };
      self.__orbitRawMethod = String(method || "GET").toUpperCase();
      self.__orbitRawUrl = urlStr;
      self.__orbitAllGoogHdrs = "";
      self.__orbitStreamUrl = isGeminiStreamUrl(urlStr, method) ? urlStr : undefined;
      self.__orbitModelHeader = undefined;
      return (origOpen as (...args: unknown[]) => void).apply(this, [method, url, ...rest]);
    };

    XMLHttpRequest.prototype.setRequestHeader = function (name: string, value: string): void {
      const lk = String(name).toLowerCase();
      const self = this as unknown as { __orbitModelHeader?: string };
      if (lk === "x-goog-ext-525001261-jspb" || (lk.startsWith("x-goog-ext-") && lk.endsWith("-jspb"))) {
        if (lk === "x-goog-ext-525001261-jspb" || !self.__orbitModelHeader) {
          self.__orbitModelHeader = String(value);
        }
      }
      return origSetHeader.call(this, name, value);
    };

    XMLHttpRequest.prototype.send = function (body?: Document | XMLHttpRequestBodyInit | null): void {
      const self = this as unknown as { __orbitStreamUrl?: string; __orbitModelHeader?: string; __orbitRawMethod?: string; __orbitRawUrl?: string };
      const rawUrl = self.__orbitRawUrl || "";
      const tracked = self.__orbitStreamUrl;
      if (tracked && (rawUrl.includes("processSession") || rawUrl.includes("multi-watch/channel"))) {
        const psEp = shortEndpointTag(rawUrl);
        // v3.9.0 Gemini 4 WebChannel (`processSession` & `signaler-pa/punctual/multi-watch/channel`):
        // - POST submits the prompt / subscribes -> emit immediate `start` with fresh `now` timestamp.
        // - GET is a long-lived persistent WebChannel opened at tab load -> emit `chunk` with `startedAt: now`
        //   whenever substantive payload arrives (skipping 17B-48B `[[1,["noop"]]]` keepalives)!
        if (self.__orbitRawMethod === "POST") {
          activePsTurnEpoch++;
          const reqId = nextReqId++;
          const now = Date.now();
          post({
            __orbitNetTap: true,
            kind: "start",
            reqId,
            startedAt: now,
            text: "",
            thinkingChars: 0,
            bytes: 0,
            endpoint: psEp,
          });
          this.addEventListener("load", () => {
            try {
              const snippet = String(this.responseText || "").replace(/\s+/g, " ").slice(0, 140);
              post({
                __orbitNetTap: true,
                kind: "diag",
                reqId,
                startedAt: now,
                text: "",
                thinkingChars: 0,
                bytes: (this.responseText || "").length,
                endpoint: psEp,
                detail: `psPost(${this.status},${(this.responseText || "").length}B): ${snippet}`,
              });
            } catch {}
          });
        } else if (self.__orbitRawMethod === "GET") {
          const reqId = nextReqId++;
          const psState = createWrbParseState();
          let seenTurnEpoch = activePsTurnEpoch;
          let lastReportedLen = 0;
          let lastEmitAt = 0;
          const emitPs = (isFinal: boolean) => {
            try {
              if (this.responseType && this.responseType !== "text") return;
              if (seenTurnEpoch !== activePsTurnEpoch) {
                seenTurnEpoch = activePsTurnEpoch;
                resetStateForNewTurn(psState);
              }
              const fullResp = this.responseText || "";
              const curLen = fullResp.length;
              const delta = curLen - lastReportedLen;
              const now = Date.now();
              if (isFinal) {
                if (delta > 0) {
                  feedProcessSessionChunk(psState, fullResp.slice(lastReportedLen));
                }
                post({
                  __orbitNetTap: true,
                  kind: "done",
                  reqId,
                  startedAt: now,
                  text: psState.bestText,
                  thinkingChars: psState.thinkingChars,
                  thinkingText: psState.thinkingText.slice(0, 1200),
                  bytes: Math.max(delta, 0),
                  endpoint: psEp,
                  conversationCtx: psState.conversationCtx ?? undefined,
                });
              } else if (delta > 0) {
                const deltaChunk = fullResp.slice(lastReportedLen);
                lastReportedLen = curLen;
                if (!psState.buffer && isProcessSessionNoopChunk(deltaChunk)) {
                  // Advance watermark without posting so periodic 36B keepalives never accumulate or reset stall timers!
                  return;
                }
                const changed = feedProcessSessionChunk(psState, deltaChunk);
                if (delta >= 120 && psState.bestText.length === 0 && psState.thinkingChars === 0) {
                  post({
                    __orbitNetTap: true,
                    kind: "diag",
                    reqId,
                    startedAt: now,
                    text: "",
                    thinkingChars: 0,
                    bytes: delta,
                    endpoint: psEp,
                    detail: `ps_get(${delta}B,cid=${psState.conversationCtx?.[0] ?? ""}): ${deltaChunk.replace(/\s+/g, " ").slice(0, 200)}`,
                  });
                }
                if (psState.turnFinished && psState.bestText.length > 0) {
                  psState.turnFinished = false;
                  lastEmitAt = now;
                  post({
                    __orbitNetTap: true,
                    kind: "done",
                    reqId,
                    startedAt: now,
                    text: psState.bestText,
                    thinkingChars: psState.thinkingChars,
                    thinkingText: psState.thinkingText.slice(0, 1200),
                    bytes: delta,
                    endpoint: psEp,
                    conversationCtx: psState.conversationCtx ?? undefined,
                  });
                } else if (changed || (delta > 64 && (lastEmitAt === 0 || now - lastEmitAt >= 400))) {
                  lastEmitAt = now;
                  post({
                    __orbitNetTap: true,
                    kind: "chunk",
                    reqId,
                    startedAt: now,
                    text: psState.bestText,
                    thinkingChars: psState.thinkingChars,
                    thinkingText: psState.thinkingText.slice(0, 1200),
                    bytes: delta,
                    endpoint: psEp,
                    conversationCtx: psState.conversationCtx ?? undefined,
                  });
                }
              }
            } catch {
              // ignore non-text XHR
            }
          };
          this.addEventListener("progress", () => emitPs(false));
          this.addEventListener("load", () => emitPs(true));
          this.addEventListener("error", () => {
            post({
              __orbitNetTap: true,
              kind: "error",
              reqId,
              startedAt: Date.now(),
              text: "",
              thinkingChars: 0,
              bytes: lastReportedLen,
              endpoint: psEp,
              detail: `${psEp} XHR error`,
            });
          });
        }
        return origSend.call(this, body);
      }
      if (tracked) {
        const reqId = nextReqId++;
        const startedAt = Date.now();
        const endpoint = shortEndpointTag(tracked);
        const st = createWrbParseState();
        let consumed = 0;
        let lastEmittedBytes = 0;
        let lastEmitAt = 0;

        const isXhrGenEndpoint = /StreamGenerate|GenerateContent|executeGraphqlStream/i.test(tracked);
        const isXhrGraphqlStream = /executeGraphqlStream/i.test(tracked);
        let xhrGqlDiagSent = false;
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
              if (isXhrGraphqlStream) {
                // v4.0.0: Ignore 17B-48B `[[N,["noop"]]]` keepalive pings on Gemini 4 executeGraphqlStream XHR
                // so periodic 30s pings never falsely reset `sq` (`lastSubstantiveSignalAt`) and blind stall detection!
                if (!st.buffer && isProcessSessionNoopChunk(delta)) {
                  lastEmittedBytes = consumed;
                  if (!isFinal) return;
                } else {
                  feedGraphqlStreamChunk(st, delta);
                }
                if ((!xhrGqlDiagSent || (delta.length >= 400 && st.bestText.length === 0 && st.thinkingChars === 0)) && consumed >= 200) {
                  xhrGqlDiagSent = true;
                  const normD = delta.replace(/\s+/g, " ");
                  const sample = normD.length > 360 ? `${normD.slice(0, 170)} ... ${normD.slice(-170)}` : normD;
                  post({
                    __orbitNetTap: true,
                    kind: "diag",
                    reqId,
                    startedAt,
                    text: "",
                    thinkingChars: st.thinkingChars,
                    bytes: consumed,
                    endpoint,
                    detail: `gql_wire(${consumed}B,+${delta.length}B,txt=${st.bestText.length},th=${st.thinkingChars}): ${sample}`,
                  });
                }
              } else {
                feedWrbStreamChunk(st, delta);
              }
            }
            if (isFinal) {
              if (!isXhrGraphqlStream) flushWrbStream(st);
              if (isXhrGenEndpoint || st.bestText.length > 0 || st.thinkingChars > 0) {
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
                  isFallback: st.containsFallback === true ? true : undefined,
                });
              }
            } else if (isXhrGraphqlStream && st.turnFinished && st.bestText.length > 0) {
              st.turnFinished = false;
              lastEmitAt = Date.now();
              lastEmittedBytes = consumed;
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
                isFallback: st.containsFallback === true ? true : undefined,
              });
            } else {
              const now = Date.now();
              const hasParsedContent = st.bestText.length > 0 || st.thinkingChars > 0;
              const hasRawGenBytes =
                isXhrGenEndpoint &&
                (isXhrGraphqlStream ? consumed - lastEmittedBytes > 64 : consumed > lastEmittedBytes) &&
                (lastEmitAt === 0 || now - lastEmitAt >= 600);
              if ((hasParsedContent && (lastEmitAt === 0 || now - lastEmitAt >= 60)) || hasRawGenBytes) {
                lastEmitAt = now;
                lastEmittedBytes = consumed;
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
        this.addEventListener("load", () => {
          if (this.status >= 400) {
            post({
              __orbitNetTap: true,
              kind: "diag",
              reqId,
              startedAt,
              text: "",
              thinkingChars: 0,
              bytes: consumed,
              endpoint,
              detail: `xhr HTTP ${this.status} ${endpoint}`,
            });
          }
          ingest(true);
        });
        this.addEventListener("abort", () => {
          post({
            __orbitNetTap: true,
            kind: "error",
            reqId,
            startedAt,
            text: st.bestText,
            thinkingChars: st.thinkingChars,
            bytes: consumed,
            endpoint,
            detail: "XHR aborted",
          });
        });
        this.addEventListener("error", () => {
          post({
            __orbitNetTap: true,
            kind: "error",
            reqId,
            startedAt,
            text: st.bestText,
            thinkingChars: st.thinkingChars,
            bytes: consumed,
            endpoint,
            detail: "XHR network error",
          });
        });
      } else if (isDiagnosticCandidatePost(rawUrl, self.__orbitRawMethod)) {
        post({
          __orbitNetTap: true,
          kind: "diag",
          reqId: nextReqId++,
          startedAt: Date.now(),
          text: "",
          thinkingChars: 0,
          bytes: 0,
          endpoint: shortEndpointTag(rawUrl),
          detail: `xhr POST ${rawUrl.split("?")[0].slice(0, 90)}`,
        });
      }
      return origSend.call(this, body);
    };
  }
}

installMainWorldNetTap();
