import {
  ParsedWorkerResponse,
  parseWorkerResponse,
  sanitizeLiveStreamPreview,
} from "../shared/delimiter";
import {
  AlertCondition,
  isGeminiUiChipText,
  isGeminiWelcomeOrNavigationChrome,
  isUiStatusChromeText,
  WorkerDomAdapter,
} from "./domAdapter";
import { createWrbParseState, feedWrbStreamChunk, flushWrbStream, type NetTapEvent } from "./netTap";

const GENERIC_REFUSAL_RE =
  /((?:^|[\s.,;])(?:tôi (?:chỉ )?)?là một mô hình ngôn ngữ|là một mô hình ngôn ngữ,\s*tôi không thể hỗ trợ bạn việc đó|tôi chỉ được thiết kế để xử lý và tạo ra văn bản|chỉ được thiết kế để xử lý và tạo ra văn bản|không được lập trình để (?:làm|hỗ trợ|giúp|thực hiện)|nằm ngoài (?:khả năng|mục đích)|chỉ có thể tạo văn bản|(?:chỉ )?là một công nghệ trí tuệ nhân tạo dựa trên văn bản|công nghệ trí tuệ nhân tạo dựa trên văn bản|không thể (?:hỗ trợ|giúp|trợ giúp|thực hiện) (?:bạn )?(?:về )?(?:việc|điều) đó|i(?:'m| am) (?:just )?a (?:large )?language model|designed (?:solely|only) to process and generate text|i(?:'m| am) a text-based ai and can(?:'t| not) (?:assist|help)|i'm having a hard time fulfilling your request|can i help you with something else instead|try something else for you|i(?:'m| am) not programmed to (?:do|assist|help|support)|as an ai(?: language model)?, i cannot|outside the purpose for which i was created)/i;

const GEMINI_TRANSIENT_ERROR_RE =
  /(i encountered an error doing what you asked|i'm having a hard time fulfilling your request|can i help you with something else instead|try something else for you|something went wrong\.?\s*(?:please )?try again|an error occurred\.?\s*(?:please )?try again|seem to be encountering an error|couldn't (?:process|generate|complete) (?:your |the )?(?:request|response|file)|tôi gặp lỗi khi thực hiện|gặp sự cố khi thực hiện|tôi đang gặp (?:lỗi|sự cố)|có vẻ (?:tôi )?đang gặp (?:lỗi|sự cố)|đã xảy ra sự cố|bạn có thể thử lại không|đã xảy ra lỗi(?:\s+khi (?:xử lý|thực hiện)|\.|,)?|không thể xử lý yêu cầu|vui lòng thử lại sau|yêu cầu của bạn nằm ngoài khả năng tôi được lập trình|tôi không được lập trình để (?:làm|hỗ trợ|giúp|thực hiện)|tôi là một mô hình ngôn ngữ nên điều đó nằm ngoài mục đích|tôi (?:chỉ )?là một công nghệ trí tuệ nhân tạo dựa trên văn bản|tôi chỉ được thiết kế để xử lý và tạo ra văn bản|tôi không thể (?:giúp bạn việc|hỗ trợ bạn việc|hỗ trợ việc|trợ giúp về) (?:điều|việc) đó|là một mô hình ngôn ngữ,\s*tôi không thể hỗ trợ bạn việc đó)/i;

export interface NetTapHandle {
  getLatest: () => NetTapEvent | null;
  getRecent?: () => NetTapEvent[];
  getRecentDiag?: () => string;
  reset?: () => void;
  subscribe: (fn: (ev: NetTapEvent) => void) => () => void;
  dispose: () => void;
}

/**
 * Starts buffering MV3 MAIN-world NetTap events BEFORE prompt submission so ultra-fast
 * StreamGenerate responses (or start frames arriving during post-click settle) are never missed.
 */
export function createNetTapHandle(
  win?: Window & typeof globalThis,
  minStartedAt = Date.now() - 1_500
): NetTapHandle {
  const target = win ?? (typeof window !== "undefined" ? window : undefined);
  let floorStartedAt = minStartedAt;
  let latest: NetTapEvent | null = null;
  const recentEvents: NetTapEvent[] = [];
  const recentDiag: string[] = [];
  const wireDiag: string[] = [];
  const listeners = new Set<(ev: NetTapEvent) => void>();

  const onMsg = (ev: MessageEvent) => {
    const data = ev?.data as Partial<NetTapEvent> | null;
    if (!data || data.__orbitNetTap !== true) return;
    if (data.kind === "diag") {
      if (typeof data.detail === "string" && data.detail) {
        if (/^(?:gql_wire|ps_get|psPost|psFetchPost|fetch HTTP|xhr HTTP|pageErr|pageRej)/i.test(data.detail)) {
          wireDiag.push(data.detail);
          if (wireDiag.length > 4) wireDiag.shift();
        } else {
          recentDiag.push(data.detail);
          if (recentDiag.length > 4) recentDiag.shift();
        }
      }
      return;
    }
    if (typeof data.startedAt === "number" && data.startedAt < floorStartedAt) return;
    const typed = data as NetTapEvent;
    latest = typed;
    recentEvents.push(typed);
    if (recentEvents.length > 24) recentEvents.shift();
    for (const fn of listeners) {
      try {
        fn(typed);
      } catch {
        // ignore listener errors
      }
    }
  };

  if (target && typeof target.addEventListener === "function") {
    target.addEventListener("message", onMsg);
  }

  return {
    getLatest: () => latest,
    getRecent: () => recentEvents.slice(),
    getRecentDiag: () => [...wireDiag, ...recentDiag].join(" | "),
    reset: () => {
      latest = null;
      recentEvents.length = 0;
      recentDiag.length = 0;
      wireDiag.length = 0;
      floorStartedAt = Date.now() - 250;
    },
    subscribe: (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    dispose: () => {
      listeners.clear();
      if (target && typeof target.removeEventListener === "function") {
        target.removeEventListener("message", onMsg);
      }
    },
  };
}

export interface CompletionDetectorOptions {
  jobId: string;
  delimiterNonce: string;
  debounceMs?: number;
  malformedGraceMs?: number;
  timeoutMs?: number;
  pollIntervalMs?: number;
  ignoreText?: string;
  autoApproveTask?: boolean;
  isDeepThinking?: boolean;
  isUltraDeepThinking?: boolean;
  onRetryUnsent?: () => void;
  onSilentDropRetry?: () => void | Promise<void>;
  silentDropDetectMs?: number;
  deadProcessSessionLimitMs?: number;
  getDiag?: () => string;
  abortSignal?: { aborted: boolean };
  win?: Window & typeof globalThis;
  netTap?: NetTapHandle;
  MutationObserverCtor?: typeof MutationObserver;
}

export type CompletionOutcome =
  | { kind: "parsed"; result: Exclude<ParsedWorkerResponse, { kind: "incomplete" }> }
  | { kind: "malformed"; detail: string }
  | { kind: "alert"; alert: AlertCondition }
  | { kind: "timeout" };

export async function waitForCompletion(
  adapter: WorkerDomAdapter,
  opts: CompletionDetectorOptions
): Promise<CompletionOutcome> {
  const debounceMs = opts.debounceMs ?? 220;
  const fastSettleMs = Math.min(debounceMs, 80);
  const malformedGraceMs = opts.malformedGraceMs ?? 15_000;
  const timeoutMs = opts.timeoutMs ?? 900_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 120;
  const ObserverCtor = opts.MutationObserverCtor ?? globalThis.MutationObserver;

  const startedAt = Date.now();
  let lastMutationAt = startedAt;
  let lastTextChangeAt = startedAt;
  let lastAnyDomMutationAt = startedAt;
  let lastSubstantiveSignalAt = startedAt;
  let lastDomThinkingSig = "";
  // v3.9.0: Never pre-seed lastObservedText from DOM before streaming begins on a fresh tab —
  // doing so previously captured Gemini 4's welcome/suggestion screen before Send flipped to Stop
  // and leaked it via `emitLiveStreamPreview("", thinkingChars)`!
  let lastObservedText = "";
  let dirty = true;
  let lastExtractAt = 0;
  let wasStreaming = false;
  let hasEverStreamed = false;
  let streamEndedAt = 0;
  let unsentRetryCount = 0;
  let silentDropRetried = false;
  let silentDropRetryAt = 0;
  let silentDropRetryInFlight = false;
  let tickCount = 0;
  const silentDropMs = opts.silentDropDetectMs ?? 15_000;
  const silentDropPostRetryMs = Math.min(18_000, Math.max(silentDropMs, 200));

  // Dual-Channel Zero-Render Network Stream Tap state (from MV3 MAIN-world netTap.ts)
  const targetWin = opts.win ?? (typeof window !== "undefined" ? window : undefined);
  let netReqId: number | null = null;
  let netActive = false;
  let netDone = false;
  let genReqId: number | null = null;
  let genActive = false;
  let genDone = false;
  let genEndpoint = "";
  let genBytes = 0;
  let genReqBytes = 0;
  let genLastByteAt = 0;
  let netIsFallback = false;
  let psActive = false;
  let netText = "";
  let netThinkingChars = 0;
  let netThinkingText = "";
  let thinkingStartedAt = 0;
  let thinkingEndedAt = 0;
  let netBytes = 0;
  let netEndpoint = "";
  let netCid = "";
  let netCidHasRid = false;
  let netLastEventAt = 0;
  let psLastEventAt = 0;
  let lastSubstantiveWireBytesAt = 0;
  let wireChunksWhileDomIdle = 0;
  let lastDomStreaming = false;
  let lastStreamEmitAt = 0;
  let lastStreamEmitSig = "";
  let lastEmittedPreview = "";
  let lastEmittedThoughtText = "";
  let lastRenderNudgeAt = startedAt;
  let lastThinkingPulseAt = startedAt;
  let lastCidFetchAt = 0;
  let cidFetchInFlight = false;
  let cidFetchAttempts = 0;
  let lastPostStreamCidAt = 0;
  let postStreamCidAttempts = 0;

  // v3.7.5: Read-only lookup of top Gemini sidebar conversation link so 0-quota SSR fetch can
  // resolve `/app/<cid>` even when the browser URL bar stayed on `/app#orbit_worker=1`.
  const findTopGeminiSidebarHref = (): string => {
    try {
      const doc = adapter.getResponseContainer()?.ownerDocument;
      if (!doc) return "";
      const sideRoots = doc.querySelectorAll<HTMLElement>(
        "conversations-list, conversation-list, .conversations-container, .conversation-items-container, bard-sidenav, mat-sidenav, nav, aside"
      );
      for (const root of Array.from(sideRoots)) {
        const nodes = root.querySelectorAll<HTMLElement>('a[href*="/app/"]');
        for (const el of Array.from(nodes)) {
          const href = el.getAttribute("href") || "";
          if (/\/app\/[a-zA-Z0-9_-]{6,}/.test(href)) {
            return href;
          }
        }
      }
    } catch {
      // ignore
    }
    return "";
  };

  const STATIC_THINKING_CHROME_RE =
    /^(?:thinking\.{0,3}|thinking…|reasoning\.{0,3}|đang\s*(?:suy\s*nghĩ|nghĩ|xử\s*lý)\.{0,3}|đang\s*(?:suy\s*nghĩ|nghĩ|xử\s*lý)…|suy\s*nghĩ\.{0,3}|suy\s*nghĩ…|show thinking|hide thinking|hiển thị quá trình tư duy|ẩn quá trình tư duy|quá trình tư duy|thought process|answer now|trả lời ngay|skip thinking|bỏ qua tư duy)$/i;

  const isPromptEchoFragment = (txt: string): boolean => {
    const promptNorm = adapter.getLastSentPromptNorm?.() ?? "";
    if (promptNorm.length < 24) return false;
    const norm = txt.replace(/\s+/g, " ").trim();
    if (norm.length < 14) return false;
    const probe = norm.slice(0, Math.min(norm.length, 64));
    return promptNorm.includes(probe);
  };

  const extractDomThinkingText = (): string => {
    try {
      const doc = adapter.getResponseContainer()?.ownerDocument;
      if (!doc) return "";
      const nodes = doc.querySelectorAll(
        'model-thoughts, response-thoughts, bard-thought-process, thoughts-header, thought-summary, .thoughts-header, .thought-header, .thought-content, [data-test-id*="thought" i], .thoughts-content, .ds-think-content, [class*="thinking-content" i], [class*="thought-summary" i]'
      );
      if (nodes && nodes.length > 0) {
        // Prefer the last non-empty thought/headline node inside the latest assistant turn
        for (let i = nodes.length - 1; i >= 0; i--) {
          const el = nodes[i] as HTMLElement;
          const txt = (el?.innerText || el?.textContent || "").replace(/\s+/g, " ").trim();
          if (
            txt.length > 0 &&
            !STATIC_THINKING_CHROME_RE.test(txt) &&
            !isGeminiWelcomeOrNavigationChrome(txt) &&
            !isPromptEchoFragment(txt)
          ) {
            return txt.slice(0, 1200);
          }
        }
      }
      // Gemini 4 React/StyleX fallback: detect live "Answer now" / "Trả lời ngay" pill + capture
      // live EN/VI thought headline text rendered inside <main> outside the composer & user prompt.
      // CRITICAL: Only scan <main> fallback when an active thought pill (`Answer now`), active network
      // stream, or mounted model-response exists — NEVER scrape welcome cards or recent chat titles!
      const mainEl = doc.querySelector("main");
      if (mainEl) {
        let hasAnswerNowPill = false;
        const btns = mainEl.querySelectorAll<HTMLElement>("button");
        for (let i = btns.length - 1; i >= 0; i--) {
          const bTxt = (btns[i].textContent || "").replace(/\s+/g, " ").trim();
          if (/^(?:answer now|trả lời ngay|skip thinking|bỏ qua tư duy)$/i.test(bTxt)) {
            hasAnswerNowPill = true;
            break;
          }
        }
        const canScanMainFallback =
          hasAnswerNowPill ||
          netActive ||
          doc.querySelector("model-response, message-content") !== null;
        if (!canScanMainFallback) return "";

        const candidates = mainEl.querySelectorAll<HTMLElement>("button, p, span, div");
        for (let i = candidates.length - 1; i >= 0; i--) {
          const el = candidates[i];
          if (
            el.closest(
              'rich-textarea, .ql-editor, .input-area-container, form, header, nav, aside, footer, mat-sidenav, bard-sidenav, [role="navigation"], [role="menu"], [role="dialog"], [role="listitem"], [contenteditable="true"], #chat-input, user-query, .user-query-container, [data-message-author-role="user"], [class*="user-query" i], [class*="query-text" i], [class*="suggestion" i], [class*="welcome" i], [class*="recent" i], [class*="conversation" i], [class*="history" i], a[href*="/app/"]'
            ) ||
            el.querySelector('rich-textarea, .ql-editor, [contenteditable="true"], textarea, #chat-input')
          ) {
            continue;
          }
          if (el.children.length > 2) continue;
          const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
          if (
            txt.length >= 8 &&
            txt.length <= 220 &&
            !STATIC_THINKING_CHROME_RE.test(txt) &&
            !isGeminiWelcomeOrNavigationChrome(txt) &&
            !isPromptEchoFragment(txt) &&
            !/You are OrbitAgents|\[REQUESTED CONTEXT\]|<blindbox_|Gemini (?:is AI|là một AI)|Ask Gemini|Hỏi Gemini|Answer now|Trả lời ngay|Skip thinking|Bỏ qua tư duy|Show thinking|Hide thinking|Hiển thị quá trình tư duy|Ẩn quá trình tư duy|prompt_suggestion|attach_file|Plan a day trip|Build a weekly checklist|keyboard_arrow_down|arrow_downward|arrow_upward|expand_more|expand_less|^(?:plus|Chat|Task|code|Neon|Helium|Heli|Carbon|Auto|Tự động)$/i.test(
              txt
            ) &&
            (/^(?:[A-Z][a-z]+ing\b|Thinking|Đang\s+|Analyzing|Checking|Verifying|Inspecting|Reading|Running|Planning|Reviewing|Designing|Testing|Building|Debugging|Compiling|Auditing|Kiểm tra|Phân tích|Đọc |Chạy |Tổng hợp|Xác minh)/i.test(
              txt
            ) ||
              (hasAnswerNowPill && txt.length >= 10 && txt.length <= 120 && /\s/.test(txt)))
          ) {
            return txt;
          }
        }
      }
      return "";
    } catch {
      return "";
    }
  };

  // Anti-Throttle Render-Nudge for hidden Chrome windows (WS_EX_LAYERED alpha=0):
  // Chromium throttles rAF & virtualized infinite-scroller on hidden tabs, leaving finished
  // responses unrendered in the chat box. Scrolling + layout-read nudges Angular/React to flush DOM!
  const nudgeHiddenTabRender = () => {
    try {
      const box = adapter.getResponseContainer();
      if (!box) return;
      const sh = box.scrollHeight;
      if (sh > 0 && box.scrollTop + box.clientHeight < sh - 8) {
        box.scrollTop = sh;
      }
      box.getBoundingClientRect?.();
      const doc = box.ownerDocument;
      const scroller = doc?.querySelector?.("infinite-scroller.chat-history, chat-window") as HTMLElement | null;
      if (scroller && scroller !== box && scroller.scrollHeight > 0) {
        scroller.scrollTop = scroller.scrollHeight;
        scroller.getBoundingClientRect?.();
      }
      // Gemini 4 React/StyleX scrollable container inside <main>
      const mainEl = doc?.querySelector?.("main") as HTMLElement | null;
      if (mainEl) {
        if (mainEl.scrollHeight > mainEl.clientHeight + 8) {
          mainEl.scrollTop = mainEl.scrollHeight;
        }
        mainEl.getBoundingClientRect?.();
        const nested = mainEl.querySelectorAll<HTMLElement>("div");
        for (let i = 0; i < nested.length && i < 24; i++) {
          const d = nested[i];
          if (d.clientHeight >= 200 && d.scrollHeight > d.clientHeight + 16) {
            d.scrollTop = d.scrollHeight;
            d.getBoundingClientRect?.();
            break;
          }
        }
      }
    } catch {
      // ignore synthetic layout read errors
    }
  };

  const emitLiveStreamPreview = (
    rawCandidate: string,
    thinkingChars: number,
    thinkingOnly = false
  ) => {
    if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) return;
    const now = Date.now();
    if (lastStreamEmitAt > 0 && now - lastStreamEmitAt < 100) return;

    // Never let an empty NetTap pulse erase live DOM-streamed preview, AND never fall back to
    // unverified welcome-screen DOM during thinking-only pulses!
    const fallbackObserved =
      !thinkingOnly &&
      hasEverStreamed &&
      lastObservedText.length > 0 &&
      !isUiStatusChromeText(lastObservedText) &&
      !isGeminiWelcomeOrNavigationChrome(lastObservedText)
        ? lastObservedText
        : "";
    const effectiveRaw = thinkingOnly
      ? ""
      : rawCandidate.length > 0
        ? rawCandidate
        : fallbackObserved;
    const previewRaw = sanitizeLiveStreamPreview(effectiveRaw);
    const preview =
      isUiStatusChromeText(previewRaw) || isGeminiWelcomeOrNavigationChrome(previewRaw)
        ? ""
        : previewRaw;
    if (preview.length === 0 && lastEmittedPreview.length > 0 && !thinkingOnly) {
      return;
    }
    if (
      preview.length > 0 &&
      preview.length < 320 &&
      (GEMINI_TRANSIENT_ERROR_RE.test(preview) || GENERIC_REFUSAL_RE.test(preview))
    ) {
      // v3.8.0: Never leak transient Gemini errors or canned LLM refusals into VS Code live chat preview
      return;
    }
    // Freeze thought text once visible answer streaming starts so answer paragraphs never masquerade as thinking!
    const domThinkNow = preview.length === 0 ? extractDomThinkingText() : "";
    const bestThought =
      netThinkingText.length >= domThinkNow.length && netThinkingText.length > 0
        ? netThinkingText
        : domThinkNow.length > 0 && domThinkNow !== "Thinking…"
          ? domThinkNow
          : lastEmittedThoughtText || domThinkNow;
    const rawThought =
      preview.length > 0 && lastEmittedThoughtText.length > 0
        ? lastEmittedThoughtText
        : bestThought;
    const thoughtText = isGeminiWelcomeOrNavigationChrome(rawThought)
      ? ""
      : rawThought.slice(0, 1200);
    if (thoughtText.length > 0 && thoughtText !== "Thinking…") {
      lastEmittedThoughtText = thoughtText;
    }
    const effectiveThinkingChars = Math.max(thinkingChars, thoughtText.length);
    if (effectiveThinkingChars > 0 && thinkingStartedAt === 0) {
      thinkingStartedAt = startedAt;
    }
    if (preview.length > 0 && thinkingStartedAt > 0 && thinkingEndedAt === 0) {
      thinkingEndedAt = now;
    }
    const thinkingSec =
      thinkingStartedAt > 0
        ? Math.max(1, Math.round(((thinkingEndedAt || now) - thinkingStartedAt) / 1000))
        : 0;

    const sig = `${preview.length}:${effectiveThinkingChars}:${thoughtText.length}:${thinkingSec}`;
    if (sig === lastStreamEmitSig || (preview.length === 0 && effectiveThinkingChars === 0)) return;
    lastStreamEmitAt = now;
    lastStreamEmitSig = sig;
    // Incremental delta over IPC: send only appended suffix when monotonic (saves >90% Native Messaging bandwidth)
    const clippedPreview = preview.slice(0, 60000);
    const isIncremental =
      lastEmittedPreview.length > 0 &&
      clippedPreview.length >= lastEmittedPreview.length &&
      clippedPreview.startsWith(lastEmittedPreview);
    const payloadText = isIncremental
      ? clippedPreview.slice(lastEmittedPreview.length)
      : clippedPreview;
    const deltaOffset = isIncremental ? lastEmittedPreview.length : 0;
    lastEmittedPreview = clippedPreview;
    try {
      void chrome.runtime.sendMessage({
        type: "STREAM_PROGRESS",
        job_id: opts.jobId,
        text_preview: payloadText,
        delta_offset: deltaOffset,
        is_delta: isIncremental,
        thinking_chars: effectiveThinkingChars,
        total_chars: preview.length,
        thinking_text: thoughtText,
        thinking_sec: thinkingSec,
      });
    } catch {
      // ignore if runtime unavailable
    }
  };

  return await new Promise<CompletionOutcome>((resolve) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const container = adapter.getResponseContainer();
    const doc = container.ownerDocument;
    // Observe <main> (covering both pre-submit /app and dynamically mounted chat-history/model-response
    // containers on Angular/React SPA route transitions!) so mutations are never missed while still
    // skipping header/sidenav/overlay animations outside <main>.
    let observeRoot: Node =
      doc?.querySelector("main") ??
      (container && container !== doc?.body ? container : null) ??
      doc?.body ??
      container;
    // Ultra-lightweight observer: NEVER walk DOM inside MutationObserver callback (prevents Chrome Page Unresponsive!)
    const observer = new ObserverCtor(() => {
      dirty = true;
      lastAnyDomMutationAt = Date.now();
    });
    const ensureObserverAttached = () => {
      const freshMain = doc?.querySelector("main");
      const targetRoot: Node =
        freshMain ??
        adapter.getResponseContainer() ??
        doc?.body ??
        observeRoot;
      if (
        (observeRoot as Element & { isConnected?: boolean })?.isConnected === false ||
        (freshMain && observeRoot !== freshMain)
      ) {
        observeRoot = targetRoot;
        if (observeRoot) {
          try {
            observer.disconnect();
            observer.observe(observeRoot, {
              childList: true,
              subtree: true,
              characterData: true,
            });
          } catch {
            // ignore observer reattach errors
          }
        }
      }
    };

    const resetInactivityTimeout = () => {
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      timeoutTimer = setTimeout(() => {
        finish({ kind: "timeout" });
      }, timeoutMs);
    };

    // v4.0.0 Anti-Regression Watermark Guard:
    // When Gemini Classic Angular opens a Canvas / Immersive artifact card mid-stream (e.g. for
    // HTML/SVG `<file_write>`), `<message-content>` collapses from 5,000+ chars down to a tiny
    // chip/footer. NEVER overwrite substantial captured content (`>= 400` chars or opened protocol
    // tag) with a tiny `< 200` char non-protocol fragment (unless it is a transient server error)!
    const isDestructiveDomRegression = (prev: string, next: string): boolean => {
      const p = prev.trim();
      const n = next.trim();
      if (p.length < 400 && !/<blindbox_(?:ops|out|request|error)\b/i.test(p)) return false;
      if (n.length >= 200) return false;
      if (/<blindbox_(?:ops|out|request|error)\b/i.test(n)) return false;
      if (GEMINI_TRANSIENT_ERROR_RE.test(n)) return false;
      return true;
    };

    // v4.0.0 Shared 0-Quota `hNvQHb` Conversation Recovery (Mid-Stream Render-Freeze + Post-Stream Canvas-Hijack):
    // Fetches the complete, server-stored UTF-8 model response directly from Google's `hNvQHb` RPC
    // without spending quota, without triggering failover, and without double-unescaping JSON-parsed
    // `wrbSt.bestText` (preserving Python/C/JS `\n` and `\"` literals verbatim!).
    const triggerCidRecovery = (mode: "mid_stream" | "post_stream"): boolean => {
      if (settled || cidFetchInFlight || typeof targetWin?.fetch !== "function") return false;
      const curHref = targetWin?.location?.href || "";
      if (!curHref.includes("gemini.google.com")) return false;
      const topSideHref = findTopGeminiSidebarHref();
      const resolvedConvUrl = (() => {
        if (/\/app\/[a-zA-Z0-9_-]{6,}/.test(curHref)) return curHref;
        if (netCid) {
          const slug = netCid.replace(/^c_/, "");
          if (slug.length >= 6) return `https://gemini.google.com/app/${encodeURIComponent(slug)}`;
        }
        if (topSideHref) {
          return topSideHref.startsWith("http")
            ? topSideHref
            : `https://gemini.google.com${topSideHref.startsWith("/") ? "" : "/"}${topSideHref}`;
        }
        return "";
      })();
      if (!resolvedConvUrl) return false;

      const nowTs = Date.now();
      cidFetchInFlight = true;
      if (mode === "post_stream") {
        postStreamCidAttempts++;
        lastPostStreamCidAt = nowTs;
      } else {
        cidFetchAttempts++;
        lastCidFetchAt = nowTs;
      }

      const fullCidForRpc = (() => {
        if (netCid && netCid.startsWith("c_")) return netCid;
        const m = resolvedConvUrl.match(/\/app\/([a-zA-Z0-9_-]{6,})/);
        return m ? (m[1].startsWith("c_") ? m[1] : `c_${m[1]}`) : "";
      })();
      const extractPageWizTokens = (): { at: string; bl: string; fsid: string } | null => {
        try {
          const scripts = doc?.scripts;
          if (!scripts) return null;
          let at = "";
          let bl = "";
          let fsid = "";
          for (let si = 0; si < scripts.length; si++) {
            const txt = scripts[si]?.textContent || "";
            if (!txt || txt.length < 20) continue;
            if (!at) {
              const m = txt.match(/"SNlM0e"\s*:\s*"([^"]+)"/);
              if (m) at = m[1];
            }
            if (!bl) {
              const m = txt.match(/"cfb2h"\s*:\s*"([^"]+)"/);
              if (m) bl = m[1];
            }
            if (!fsid) {
              const m = txt.match(/"FdrFJe"\s*:\s*"([^"]+)"/);
              if (m) fsid = m[1];
            }
            if (at && bl && fsid) break;
          }
          return at ? { at, bl, fsid } : null;
        } catch {
          return null;
        }
      };
      const isPromptBoilerplate = (payload: string): boolean => {
        const p = payload.trim();
        return (
          p.length === 0 ||
          /^(?:\.{2,}|\[Nội dung|\[TASK|\[SYSTEM|\[REQUESTED CONTEXT\])/i.test(p) ||
          /You are OrbitAgents|MANDATORY LANGUAGE|file_write path="(?:\.\.\.|rel\/f)"|\[SYSTEM EXECUTION CONTRACT|Continuing this local workspace task from saved tool results|Completed tool outputs so far:|### Current Task Plan|### Progress Already Completed|Core: <read_file path="f"|Extra groups via <tool_help/i.test(p)
        );
      };
      const tryExtractFromPayloadText = (
        rawText: string,
        viaTag: string,
        alreadyUnescaped: boolean,
        allowRelaxedOnPost: boolean
      ): boolean => {
        if (settled || !rawText || rawText.length < 20) return false;
        const norm = alreadyUnescaped
          ? rawText
          : rawText
              .replace(/\\u003c/gi, "<")
              .replace(/\\u003e/gi, ">")
              .replace(/\\u0026/gi, "&")
              .replace(/\\"/g, '"')
              .replace(/\\n/g, "\n");
        const tryParse = (candidate: string, relaxed: boolean): boolean => {
          const parsed = parseWorkerResponse(candidate, opts.jobId, opts.delimiterNonce, relaxed);
          if (parsed.kind === "incomplete") return false;
          const bodyToCheck =
            parsed.kind === "success"
              ? parsed.artifact
              : parsed.kind === "ops"
                ? parsed.opsXml
                : parsed.kind === "request"
                  ? parsed.requestXml
                  : parsed.detail;
          if (isPromptBoilerplate(bodyToCheck)) return false;
          finish({ kind: "parsed", result: parsed }, viaTag);
          return true;
        };
        if (alreadyUnescaped) {
          if (tryParse(norm, false)) return true;
          if (allowRelaxedOnPost && tryParse(norm, true)) return true;
          return false;
        }
        let searchFrom = norm.length;
        let checked = 0;
        while (searchFrom > 0 && checked < 6) {
          const idx = norm.lastIndexOf(opts.delimiterNonce, searchFrom - 1);
          if (idx === -1) break;
          checked++;
          searchFrom = idx;
          const snippet = norm.slice(Math.max(0, idx - 2500), Math.min(norm.length, idx + 500_000));
          if (tryParse(snippet, false)) return true;
          if (allowRelaxedOnPost && tryParse(snippet, true)) return true;
        }
        return false;
      };
      const wizTok = fullCidForRpc ? extractPageWizTokens() : null;
      const allowRelaxed = mode === "post_stream";
      const tagPrefix = mode === "post_stream" ? "postStream_" : "";
      const runCidRecovery = async () => {
        // 1) Primary (v4.0.0): Gemini 4 native 0-quota read-only `hNvQHb` conversation RPC
        if (fullCidForRpc && wizTok) {
          try {
            const qs = new URLSearchParams({ rpcids: "hNvQHb", hl: "en", rt: "c" });
            if (wizTok.bl) qs.set("bl", wizTok.bl);
            if (wizTok.fsid) qs.set("f.sid", wizTok.fsid);
            const fReq = JSON.stringify([
              [["hNvQHb", JSON.stringify([fullCidForRpc, 10, null, 1, [0], [4], null, 1]), null, "generic"]],
            ]);
            const body = new URLSearchParams({ "f.req": fReq, at: wizTok.at }).toString();
            const r = await targetWin.fetch(
              `https://gemini.google.com/_/BardChatUi/data/batchexecute?${qs.toString()}`,
              {
                method: "POST",
                credentials: "include",
                headers: {
                  "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
                  "X-Same-Domain": "1",
                },
                body,
              }
            );
            const rpcTxt = r.ok ? await r.text() : "";
            if (settled) return;
            if (rpcTxt) {
              const wrbSt = createWrbParseState();
              feedWrbStreamChunk(wrbSt, rpcTxt);
              flushWrbStream(wrbSt);
              // v4.0.0 Follow-up Baseline Guard: when polling `hNvQHb` on the SAME `cid` during a
              // follow-up turn, ignore candidates identical to `opts.ignoreText` (Turn N-1's reply/refusal)
              // so mid-stream/post-stream recovery never re-captures the previous turn!
              const ignoredBaselineNorm = (opts.ignoreText ?? "").trim();
              const wrbBestTrim = (wrbSt.bestText ?? "").trim();
              const isStalePrevTurn =
                ignoredBaselineNorm.length >= 16 &&
                wrbBestTrim.length > 0 &&
                wrbBestTrim === ignoredBaselineNorm;
              if (
                !isStalePrevTurn &&
                wrbSt.bestText &&
                tryExtractFromPayloadText(wrbSt.bestText, `${tagPrefix}cidFetch_hNvQHb`, true, allowRelaxed)
              ) {
                return;
              }
              if (
                !isStalePrevTurn &&
                tryExtractFromPayloadText(rpcTxt, `${tagPrefix}cidFetch_hNvQHb_raw`, false, allowRelaxed)
              ) {
                return;
              }
              // If post-stream `wrbSt.bestText` delivered clean longer non-boilerplate response text
              // (e.g. plain-text answer hidden by Canvas), promote it into `lastObservedText`!
              if (
                !isStalePrevTurn &&
                mode === "post_stream" &&
                wrbSt.bestText &&
                !isPromptBoilerplate(wrbSt.bestText) &&
                !isUiStatusChromeText(wrbSt.bestText) &&
                !isGeminiUiChipText(wrbSt.bestText) &&
                wrbSt.bestText.trim().length > lastObservedText.trim().length
              ) {
                lastObservedText = wrbSt.bestText;
                lastMutationAt = Date.now();
                lastTextChangeAt = Date.now();
                return;
              }
              if (!rpcTxt.includes("1167")) {
                try {
                  if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
                    const compactRpc = rpcTxt.replace(/\s+/g, " ");
                    const preview = wrbSt.bestText
                      ? `cand=${wrbSt.bestText.slice(0, 120)}`
                      : `raw=${compactRpc.slice(0, 180)}`;
                    void chrome.runtime.sendMessage({
                      type: "CONTENT_KEEPALIVE",
                      job_id: opts.jobId,
                      diag: `job_wait(CID:${opts.jobId.slice(-6)}):mode=${mode};rpc=hNvQHb;http=${r.status};len=${rpcTxt.length};cid=${fullCidForRpc};${preview}`,
                    });
                  }
                } catch {
                  // ignore
                }
              }
              return;
            }
          } catch {
            // fall through to GET SSR check
          }
        }
        // 2) Fallback: GET /app/<cid> SSR HTML check
        try {
          const r = await targetWin.fetch(resolvedConvUrl, { method: "GET", credentials: "include" });
          const html = r.ok ? await r.text() : "";
          if (settled || !html || html.length < 400) return;
          if (tryExtractFromPayloadText(html, `${tagPrefix}cidFetch_ssr`, false, allowRelaxed)) return;
        } catch {
          // ignore
        }
      };
      void runCidRecovery().finally(() => {
        cidFetchInFlight = false;
      });
      return true;
    };

    const isSameAsIgnored = (txt: string): boolean => {
      if (opts.ignoreText === undefined) return false;
      const normTxt = txt.replace(/\s+/g, " ").trim();
      if (normTxt !== opts.ignoreText.replace(/\s+/g, " ").trim()) return false;
      // v3.9.0: Never let a stale error bubble mask a freshly-returned transient Gemini error!
      if (normTxt.length < 260 && GEMINI_TRANSIENT_ERROR_RE.test(normTxt) && Date.now() - startedAt >= 8_000) {
        return false;
      }
      return true;
    };

    type CompleteWorkerResponse = Exclude<ReturnType<typeof parseWorkerResponse>, { kind: "incomplete" }>;
    const preferPristineNetTap = (
      domText: string,
      domParsed: CompleteWorkerResponse,
      allowRelaxed: boolean
    ): { result: CompleteWorkerResponse; source: string } => {
      // v4.1.0 Raw-Wire Anti-KaTeX Priority:
      // Gemini's DOM Markdown/KaTeX renderer can flatten newlines and turn `||` into `\vert`
      // whenever JS/TS/Shell code inside `<blindbox_ops>` contains multiple `$` template literals (`${...}`).
      // Whenever NetTap captured the pristine raw HTTP wire payload (`netText`) and it parses cleanly
      // with comparable coverage (or cleaner code/ops), ALWAYS prefer `netText` over DOM-rendered text!
      const rawWire = netText.trim();
      if (!rawWire || isSameAsIgnored(rawWire)) {
        return { result: domParsed, source: "dom" };
      }
      const wireStrict = parseWorkerResponse(rawWire, opts.jobId, opts.delimiterNonce, false);
      const wireParsed =
        wireStrict.kind !== "incomplete"
          ? wireStrict
          : allowRelaxed
            ? parseWorkerResponse(rawWire, opts.jobId, opts.delimiterNonce, true)
            : wireStrict;
      if (wireParsed.kind === "incomplete") {
        return { result: domParsed, source: "dom" };
      }
      const domHasCodeOps =
        /<(?:blindbox_ops|file_write|file_patch|replace_lines|run_script)\b/i.test(domText);
      const wireHasCodeOps =
        /<(?:blindbox_ops|file_write|file_patch|replace_lines|run_script)\b/i.test(rawWire);
      const wireCoverageOk =
        rawWire.length >= Math.floor(domText.trim().length * 0.8) ||
        (wireHasCodeOps && !domHasCodeOps);
      const domHasLatexCorruption = /\\(?:vert|mid)\b/.test(domText) && !/\\(?:vert|mid)\b/.test(rawWire);
      if (wireCoverageOk || domHasLatexCorruption) {
        return {
          result: wireParsed,
          source: wireStrict.kind !== "incomplete" ? "netTap_wire_prefer_strict" : "netTap_wire_prefer_relaxed",
        };
      }
      return { result: domParsed, source: "dom" };
    };

    const tryResolveFromNetTap = (isFinal: boolean): boolean => {
      const trimmed = netText.trim();
      if (!trimmed) return false;
      if (isSameAsIgnored(trimmed)) return false;

      // 1. Zero-render instant strict match (resolves in 0ms without waiting for DOM layout!)
      const strict = parseWorkerResponse(trimmed, opts.jobId, opts.delimiterNonce, false);
      if (strict.kind !== "incomplete") {
        finish({ kind: "parsed", result: strict }, "netTap_strict");
        return true;
      }

      if (!isFinal) return false;

      // 2. StreamGenerate / GraphQL HTTP EOF reached: reject server fallbacks & refusals immediately!
      if (
        (netIsFallback && trimmed.length < 360 && !/<blindbox_(?:out|ops|request|error)\b/i.test(trimmed)) ||
        (trimmed.length < 260 && GEMINI_TRANSIENT_ERROR_RE.test(trimmed))
      ) {
        const fbTag = netIsFallback ? " [containsFallback]" : "";
        finish({
          kind: "alert",
          alert: {
            reason: "UPSTREAM_ERROR",
            detail: `Gemini returned transient server error (auto-retry)${fbTag}: "${trimmed.slice(0, 140)}"`,
          },
        }, "netTap_fallback");
        return true;
      }
      if (trimmed.length < 260 && GENERIC_REFUSAL_RE.test(trimmed)) {
        finish({
          kind: "malformed",
          detail: `Model emitted generic refusal without XML protocol tags (caught via Zero-Render Stream Tap, snip=${JSON.stringify(trimmed.replace(/\s+/g, " ").slice(0, 160))})`,
        }, "netTap_refusal");
        return true;
      }

      const relaxed = parseWorkerResponse(trimmed, opts.jobId, opts.delimiterNonce, true);
      if (relaxed.kind !== "incomplete") {
        finish({ kind: "parsed", result: relaxed }, "netTap_relaxed");
        return true;
      }

      if (
        opts.malformedGraceMs === undefined &&
        !/<blindbox_(?:ops|request)\b/i.test(trimmed)
      ) {
        const rescued = trimmed
          .replace(/^[\s\S]*?<blindbox_out\b[^>]*>/i, "")
          .replace(/<\/blindbox_out>[\s\S]*$/i, "")
          .replace(/<blindbox_summary\b[\s\S]*$/i, "")
          .trim();
        if (
          rescued.length > 0 &&
          !isUiStatusChromeText(rescued) &&
          !isGeminiUiChipText(rescued) &&
          !isGeminiWelcomeOrNavigationChrome(rescued) &&
          !(rescued.length < 320 && GEMINI_TRANSIENT_ERROR_RE.test(rescued)) &&
          !(rescued.length < 260 && GENERIC_REFUSAL_RE.test(rescued))
        ) {
          finish({
            kind: "parsed",
            result: { kind: "success", artifact: rescued, summary: "" },
          });
          return true;
        }
      }
      return false;
    };

    const isGenEndpointName = (ep?: string): boolean =>
      Boolean(ep && /StreamGenerate|GenerateContent|executeGraphqlStream/i.test(ep));

    const handleNetTapEvent = (data: Partial<NetTapEvent>) => {
      if (settled || data.kind === "diag") return;
      const isChannelEndpoint =
        data.endpoint === "processSession" || data.endpoint === "multi-watch";
      if (
        !isChannelEndpoint &&
        typeof data.startedAt === "number" &&
        data.startedAt < startedAt - 5_000
      ) {
        return; // Ignore older turn's stream
      }
      // v1.1.2 / v3.9.0: Ignore background Gemini `batchexecute` RPCs with 0 text/thinking/bytes,
      // and empty `executeGraphqlStream` DONE/ERROR closures — NEVER drop `executeGraphqlStream`
      // `start` events (which legitimately start at 0B while Neon/Helium is thinking before first chunk)!
      const isBatchEp = Boolean(data.endpoint && data.endpoint.startsWith("batchexecute"));
      const isEmptyBackgroundRpc =
        (isBatchEp || (data.endpoint === "executeGraphqlStream" && data.kind !== "start")) &&
        !(typeof data.text === "string" && data.text.length > 0) &&
        !(typeof data.thinkingChars === "number" && data.thinkingChars > 0) &&
        !(typeof data.bytes === "number" && data.bytes > 0);
      if (isEmptyBackgroundRpc) {
        return;
      }

      const now = Date.now();
      const isGenEv = isGenEndpointName(data.endpoint);
      const isPsEv = isChannelEndpoint;

      if (
        !isPsEv &&
        !isGenEv &&
        netReqId !== null &&
        data.reqId !== netReqId &&
        data.kind !== "start"
      ) {
        if (typeof data.reqId === "number" && data.reqId < netReqId) return;
      }
      if (
        isBatchEp &&
        (genActive || netEndpoint === "processSession" || netEndpoint === "multi-watch") &&
        data.kind === "done"
      ) {
        // Never let a background batchexecute RPC EOF flip `netActive = false` while a live stream is open
        return;
      }

      const composerStillUnsent = (() => {
        try {
          const inp = adapter.getInputElement();
          if (!inp) return false;
          const len = (
            (inp as HTMLTextAreaElement).value ??
            inp.textContent ??
            ""
          ).trim().length;
          return len > 20;
        } catch {
          return false;
        }
      })();
      // Gemini's persistent background `processSession` WebChannel sends routine ~374B-383B session
      // sync frames every ~30s with 0 text & 0 thinking. NEVER let those routine pings hijack
      // `StreamGenerate`'s endpoint/reqId, falsely reset domQuiet/sigQuiet, or trigger the 20s idle decay!
      const isRoutineProcessSessionFrame =
        isPsEv &&
        !(typeof data.text === "string" && data.text.length > 0) &&
        !(typeof data.thinkingChars === "number" && data.thinkingChars > 0) &&
        (data.kind === "start" || (typeof data.bytes === "number" && data.bytes <= 512));

      if (isGenEv) {
        if (typeof data.reqId === "number") {
          if (genReqId === null || data.reqId > genReqId) {
            // New StreamGenerate / executeGraphqlStream request (Gemini 4 opens multiple GraphQL
            // streams per turn!): reset per-request watermark so new chunks always advance genBytes
            // and genLastByteAt instead of being shadowed by an earlier request's byte count!
            genReqId = data.reqId;
            genReqBytes = 0;
            netReqId = data.reqId;
          } else if (data.kind === "start" && data.reqId === genReqId) {
            genReqBytes = 0;
          }
        }
        genEndpoint = data.endpoint!;
        netEndpoint = data.endpoint!;
      } else if (!genActive && genEndpoint.length === 0) {
        if (typeof data.reqId === "number" && !isRoutineProcessSessionFrame && !(isBatchEp && psActive)) {
          netReqId = data.reqId;
        }
        if (typeof data.endpoint === "string" && data.endpoint.length > 0 && !isRoutineProcessSessionFrame && !(isBatchEp && psActive)) {
          netEndpoint = data.endpoint;
        }
      }

      if (isPsEv && !isRoutineProcessSessionFrame) {
        psLastEventAt = now;
      } else if (isPsEv && psActive && typeof data.bytes === "number" && data.bytes >= 60) {
        // Google's `processSession` emits live 89B timestamp heartbeats every 20.0s while thinking:
        // keep `psActive` alive accurately without touching `lastSubstantiveSignalAt`!
        psLastEventAt = now;
      }
      if (!isRoutineProcessSessionFrame) {
        netLastEventAt = now;
        lastAnyDomMutationAt = now;
        resetInactivityTimeout();
      } else if (isPsEv && data.kind === "start" && !genActive && genEndpoint.length === 0) {
        // Pure Gemini 4 WebChannel POST submit (when no StreamGenerate exists) still activates psActive
        psLastEventAt = now;
        psActive = true;
        netEndpoint = "processSession";
        netActive = genActive || psActive;
        resetInactivityTimeout();
      }

      if (typeof data.thinkingChars === "number" && data.thinkingChars > netThinkingChars) {
        netThinkingChars = data.thinkingChars;
        lastSubstantiveSignalAt = now;
        if (thinkingStartedAt === 0) thinkingStartedAt = startedAt;
      }
      if (typeof data.thinkingText === "string" && data.thinkingText.length > netThinkingText.length) {
        netThinkingText = data.thinkingText;
        lastSubstantiveSignalAt = now;
        if (thinkingStartedAt === 0) thinkingStartedAt = startedAt;
      }
      if (typeof data.bytes === "number") {
        if (isGenEv) {
          const isCurrentGenReq =
            genReqId === null || typeof data.reqId !== "number" || data.reqId === genReqId;
          if (isCurrentGenReq && data.bytes > genReqBytes) {
            const delta = data.bytes - genReqBytes;
            genReqBytes = data.bytes;
            genBytes += delta;
            genLastByteAt = now;
            netBytes = Math.max(netBytes, genBytes);
            if (!composerStillUnsent && delta > 0) {
              lastSubstantiveSignalAt = now;
              if (delta > 512) {
                lastSubstantiveWireBytesAt = now;
                if (!lastDomStreaming) {
                  wireChunksWhileDomIdle++;
                }
                if (postStreamCidAttempts > 0) {
                  postStreamCidAttempts = 0;
                  lastPostStreamCidAt = 0;
                }
              }
            }
          }
        } else if (isPsEv) {
          if (!isRoutineProcessSessionFrame) {
            netBytes += Math.max(0, data.bytes);
            if (!composerStillUnsent && data.bytes > 512) {
              lastSubstantiveSignalAt = now;
              lastSubstantiveWireBytesAt = now;
              if (!lastDomStreaming) {
                wireChunksWhileDomIdle++;
              }
              if (postStreamCidAttempts > 0) {
                postStreamCidAttempts = 0;
                lastPostStreamCidAt = 0;
              }
            }
          }
        } else if (data.bytes > netBytes) {
          netBytes = data.bytes;
        }
      }
      // v4.0.0 Active-Turn `netCid` Lock:
      // Only accept `conversationCtx[0]` from the CURRENT turn's generation stream (`executeGraphqlStream` /
      // `StreamGenerate`) or Classic Angular `processSession` (when no GraphQL stream is active).
      // NEVER let background `executeQuery`, `batchexecute`, or `multi-watch` sidebar sync packets clobber
      // the live turn's freshly-issued conversation ID with an older conversation ID!
      if (
        Array.isArray(data.conversationCtx) &&
        typeof data.conversationCtx[0] === "string" &&
        data.conversationCtx[0].length > 3
      ) {
        const isCurrentGenCid =
          isGenEv &&
          (genReqId === null || typeof data.reqId !== "number" || data.reqId >= genReqId);
        const isPrimaryPsCid =
          data.endpoint === "processSession" && !genActive && genEndpoint.length === 0;
        if (isCurrentGenCid || isPrimaryPsCid) {
          const hasRid =
            typeof data.conversationCtx[1] === "string" &&
            data.conversationCtx[1].startsWith("r_");
          if (hasRid || !netCidHasRid || data.conversationCtx[0] === netCid) {
            netCid = data.conversationCtx[0];
            if (hasRid) netCidHasRid = true;
          }
        }
      }
      if (data.isFallback === true) {
        netIsFallback = true;
      }
      if (typeof data.text === "string" && data.text.length > 0) {
        if (data.text !== netText) {
          netText = data.text;
          lastMutationAt = now;
          lastTextChangeAt = now;
          lastSubstantiveSignalAt = now;
        }
      }

      if (data.kind === "start" || data.kind === "chunk") {
        if (isGenEv) {
          genActive = true;
          genDone = false;
        } else if (isPsEv && !isRoutineProcessSessionFrame) {
          psActive = true;
        } else if (!isPsEv && !isBatchEp) {
          psActive = true;
        }
        netActive = genActive || psActive;
        if (
          netText.length > 0 ||
          netThinkingChars > 0 ||
          (isPsEv && !composerStillUnsent && !isRoutineProcessSessionFrame && netBytes > 512)
        ) {
          hasEverStreamed = true;
        }
        if (!tryResolveFromNetTap(false)) {
          emitLiveStreamPreview(netText, netThinkingChars, netText.length === 0);
        }
      } else if (data.kind === "done") {
        if (isGenEv) {
          if (genReqId === null || data.reqId === undefined || data.reqId >= genReqId) {
            genActive = false;
            genDone = true;
          }
        } else if (isPsEv) {
          psActive = false;
        } else if (!genActive && !isBatchEp) {
          psActive = false;
        }
        netActive = genActive || psActive;
        if (
          netText.length > 0 ||
          netThinkingChars > 0 ||
          (isPsEv && !composerStillUnsent && !isRoutineProcessSessionFrame && netBytes > 512)
        ) {
          netDone = true;
          hasEverStreamed = true;
          streamEndedAt = now;
        }
        if (tryResolveFromNetTap(true)) return;
        // If stream finished with text that couldn't be parsed immediately (e.g. strict unit test),
        // feed it into lastObservedText so DOM-path settlement handles it cleanly.
        if (netText.trim().length > 0 && lastObservedText.trim().length === 0) {
          lastObservedText = netText;
          lastMutationAt = now;
          lastTextChangeAt = now;
        }
      } else if (data.kind === "error") {
        if (isGenEv) {
          genActive = false;
        } else if (isPsEv) {
          psActive = false;
        } else if (!genActive) {
          psActive = false;
        }
        netActive = genActive || psActive;
      }
    };

    const onWindowMessage = (ev: MessageEvent) => {
      const data = ev?.data as Partial<NetTapEvent> | null;
      if (!data || data.__orbitNetTap !== true) return;
      handleNetTapEvent(data);
    };

    let unsubNetTap: (() => void) | null = null;
    if (opts.netTap) {
      unsubNetTap = opts.netTap.subscribe(handleNetTapEvent);
    } else if (targetWin && typeof targetWin.addEventListener === "function") {
      targetWin.addEventListener("message", onWindowMessage);
    }

    const finish = (outcome: CompletionOutcome, via = "dom") => {
      if (settled) return;
      settled = true;
      try {
        if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
          const elSec = Math.round((Date.now() - startedAt) / 1000);
          const mrCount = doc?.querySelectorAll?.("model-response")?.length ?? 0;
          void chrome.runtime.sendMessage({
            type: "CONTENT_KEEPALIVE",
            job_id: opts.jobId,
            diag: `job_wait(DONE:${opts.jobId.slice(-6)}):via=${via};kind=${outcome.kind};el=${elSec}s;mr=${mrCount};respLen=${lastObservedText.length};net=${netEndpoint || "none"}:${netText.length}c/${netBytes}B;cid=${netCid || "none"}`,
          });
        }
      } catch {
        // ignore diag error
      }
      observer.disconnect();
      if (unsubNetTap) {
        unsubNetTap();
        unsubNetTap = null;
      } else if (targetWin && typeof targetWin.removeEventListener === "function") {
        targetWin.removeEventListener("message", onWindowMessage);
      }
      if (pollTimer !== null) clearInterval(pollTimer);
      if (keepaliveTimer !== null) clearInterval(keepaliveTimer);
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      resolve(outcome);
    };

    observer.observe(observeRoot, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    const evaluate = () => {
      if (settled) return;
      if (opts.abortSignal?.aborted) {
        finish({ kind: "timeout" });
        return;
      }
      tickCount++;
      if (tickCount % 8 === 0) {
        ensureObserverAttached();
      }

      // Check alert banners on first tick and every 4th tick (~600ms) to avoid DOM thrashing
      if (tickCount === 1 || tickCount % 4 === 0) {
        const alert = adapter.detectAlertCondition();
        if (alert) {
          finish({ kind: "alert", alert });
          return;
        }
      }

      const domStreaming = adapter.isStreaming();
      lastDomStreaming = domStreaming;
      if (domStreaming) {
        wireChunksWhileDomIdle = 0;
      }
      // Auto-dismiss Gemini onboarding ("Hand off tasks to Gemini") & Connected Apps permission dialogs
      // (avoid scanning every button on the page while streaming cleanly!)
      if (tickCount === 1 || (!domStreaming && tickCount % 12 === 0)) {
        adapter.tryDismissOnboardingOrConsentDialog?.();
      }
      if (opts.autoApproveTask && adapter.tryAutoApproveTaskPrompt) {
        adapter.tryAutoApproveTaskPrompt();
      }
      const now = Date.now();
      // Persistent Gemini 4 `processSession` WebChannel stays open between turns and sends 89B
      // live timestamp heartbeats every 20.0s while thinking: allow 45s while streaming (20s idle)
      // — NEVER clear `genActive` while a live `StreamGenerate` / `GenerateContent` HTTP stream is open!
      const psDecayMs = domStreaming ? 45_000 : 20_000;
      if (psActive && psLastEventAt > 0 && now - psLastEventAt >= psDecayMs) {
        psActive = false;
      }
      netActive = genActive || psActive;

      // v4.0.0 Wire-Active Streaming Continuity (DOM-Blank Proof!):
      // When Angular/React temporarily clears or unmounts the chat DOM (`domStreaming=false`, `mainL=1805`)
      // while `processSession` / `executeGraphqlStream` is STILL pouring KB/MB of real generation frames,
      // keep `streaming = true` so `streamEndedAt` & post-stream `hNvQHb` attempts NEVER burn prematurely
      // before the real wire payload finishes!
      const wireActivelyStreaming =
        !netDone &&
        netActive &&
        netBytes >= 2_000 &&
        wireChunksWhileDomIdle >= 2 &&
        lastSubstantiveWireBytesAt > 0 &&
        now - lastSubstantiveWireBytesAt < 4_000;
      const streaming = domStreaming || wireActivelyStreaming;

      // Self-healing unsent-composer guard (v3.9.0):
      // Whenever >20 chars are STILL stuck inside the composer AND no response matching the current turn
      // exists AND either (!streaming) OR (respLen=0 & netBytes<=64 — catches lingering Gemini 4 spinner
      // blocking self-heal nudge `inLen=249`!), retry clicking Send at 5s and 12s, then fail fast at 26s!
      const hasCurrentTurnNonceInText =
        Boolean(opts.delimiterNonce) && lastObservedText.includes(opts.delimiterNonce);
      const canCheckUnsentComposer =
        !streaming || (lastObservedText.length === 0 && netBytes <= 64);
      if (canCheckUnsentComposer && !hasCurrentTurnNonceInText && now - startedAt >= 5_000) {
        const inputEl = adapter.getInputElement();
        const stuckLen = inputEl
          ? (
              (inputEl as HTMLTextAreaElement).value ??
              inputEl.textContent ??
              ""
            ).trim().length
          : 0;
        if (stuckLen > 20) {
          if (unsentRetryCount === 0 && opts.onRetryUnsent) {
            unsentRetryCount = 1;
            try {
              opts.onRetryUnsent();
            } catch {
              // ignore
            }
          } else if (unsentRetryCount === 1 && now - startedAt >= 12_000 && opts.onRetryUnsent) {
            unsentRetryCount = 2;
            try {
              opts.onRetryUnsent();
            } catch {
              // ignore
            }
          } else if (now - startedAt >= 26_000) {
            finish({
              kind: "alert",
              alert: {
                reason: "DOM_ERROR",
                detail: `Prompt remained unsent in composer (${stuckLen} chars) after ${unsentRetryCount} retries; ${opts.getDiag?.() ?? ""}`,
              },
            });
            return;
          }
          return;
        }
      }

      // While Gemini is actively streaming, extract on DOM mutation (>=180ms) OR unconditionally every 1500ms
      // so respLen NEVER stays stuck at 0 while keeping main-thread DOM scan overhead low on long chats!
      if (streaming) {
        wasStreaming = true;
        hasEverStreamed = true;
        streamEndedAt = 0;
        if (netDone && tryResolveFromNetTap(true)) return;
        const hadDomMutation = dirty;
        if ((dirty && now - lastExtractAt >= 180) || now - lastExtractAt >= 1_500) {
          dirty = false;
          lastExtractAt = now;
          const streamingText = adapter.getLatestResponseText(opts.delimiterNonce);
          const isOldTurn = opts.ignoreText !== undefined && streamingText === opts.ignoreText;
          if (
            !isOldTurn &&
            streamingText.trim().length > 0 &&
            !isUiStatusChromeText(streamingText) &&
            !isGeminiUiChipText(streamingText) &&
            !isDestructiveDomRegression(lastObservedText, streamingText) &&
            streamingText !== lastObservedText
          ) {
            lastObservedText = streamingText;
            lastMutationAt = now;
            lastTextChangeAt = now;
            lastSubstantiveSignalAt = now;
            resetInactivityTimeout();
            emitLiveStreamPreview(lastObservedText, netThinkingChars);
          } else if (hadDomMutation && !isOldTurn && lastObservedText.length > 0) {
            // Live DOM mutations occurring inside response container while streaming: keep inactivity alive,
            // but DO NOT reset lastTextChangeAt so a spinning cursor/button never freezes a finished response!
            lastMutationAt = now;
            resetInactivityTimeout();
          }
        }
        // Anti-freeze mid-stream render nudge (v3.8.0):
        // Even AFTER response text has started appearing (respLen > 0), hidden/occluded Chrome tabs
        // can freeze virtualized React/Angular DOM flushes for 60s+ (observed on VZF2Z4 Turn 0!).
        // Nudging scroll/layout every 2.5s whenever text hasn't moved for >= 2s flushes pending tokens cleanly.
        if (
          now - lastRenderNudgeAt >= 2_500 &&
          (lastObservedText.length === 0 || now - lastTextChangeAt >= 2_000)
        ) {
          lastRenderNudgeAt = now;
          nudgeHiddenTabRender();
          if (lastObservedText.length === 0) {
            const liveDomThink = extractDomThinkingText();
            if (liveDomThink.length > 0 && liveDomThink !== lastDomThinkingSig) {
              lastDomThinkingSig = liveDomThink;
              lastSubstantiveSignalAt = now;
              emitLiveStreamPreview("", Math.max(netThinkingChars, liveDomThink.length), true);
            }
          }
        }
        // Check whether a real Stop button is mounted BEFORE any mid-stream resolution!
        // CRITICAL (v3.8.0): NEVER resolve mid-stream while Gemini's Stop button is still active —
        // models frequently emit `<blindbox_request><update_plan .../></blindbox_request>` AND then
        // immediately stream `<blindbox_ops>` (6+ files) in the SAME turn; resolving early amputates
        // `<blindbox_ops>` AND causes the follow-up turn to collide with the live Stop button!
        const hasGenuineStopButton = (() => {
          try {
            const doc = adapter.getResponseContainer()?.ownerDocument;
            if (!doc) return false;
            const inp = adapter.getInputElement();
            const hasLayout = (() => {
              try {
                if (!inp) return false;
                const r = inp.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              } catch {
                return false;
              }
            })();
            const stopEls = doc.querySelectorAll<HTMLElement>(
              'button.stop, button[aria-label*="Stop" i], button[aria-label*="Ngừng" i], button[aria-label*="Dừng" i], [role="button"][aria-label*="Stop" i], [role="button"][aria-label*="Ngừng" i], [role="button"][aria-label*="Dừng" i], mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"]'
            );
            for (const el of Array.from(stopEls)) {
              if (el.closest("header, nav, aside, mat-sidenav, bard-sidenav, tts-control, message-actions")) continue;
              const aria = (el.getAttribute("aria-label") ?? el.textContent ?? "").toLowerCase();
              if (/\b(?:stop listening|stop reading|stop speaking|stop audio|dừng đọc|ngừng đọc)\b/i.test(aria)) {
                continue;
              }
              if (hasLayout) {
                const r = el.getBoundingClientRect();
                if (r.width === 0 || r.height === 0) continue;
              }
              return true;
            }
          } catch {
            // ignore DOM check errors
          }
          const diagLower = (opts.getDiag?.() ?? "").toLowerCase();
          return /\b(stop|ngừng|dừng)\b/i.test(diagLower);
        })();

        // Detect unclosed <blindbox_ops>/<blindbox_out>/<blindbox_request> so we NEVER truncate a live
        // multi-file stream (e.g. 382KB Neon High response) right after its first </file_write>!
        const hasUnclosedProtocolTag = (() => {
          const checkOpen = (tag: string): boolean => {
            const openIdx = lastObservedText.search(new RegExp(`<${tag}\\b`, "i"));
            if (openIdx === -1) return false;
            const closeIdx = lastObservedText.toLowerCase().lastIndexOf(`</${tag}>`);
            return closeIdx < openIdx;
          };
          return (
            checkOpen("blindbox_ops") ||
            checkOpen("blindbox_out") ||
            checkOpen("blindbox_request")
          );
        })();

        // Fast-path:
        // 1) Immediate (150-250ms) when NO genuine Stop button, NO live network stream, and NO unclosed tag.
        // 2) Settled strict-closed rescue (4s of 0 new text chars): if a complete, strictly closed protocol
        //    block matching THIS exact job_id + nonce is already in DOM with NO unclosed protocol tags,
        //    resolve in 4s instead of burning 240s (4 minutes!) on a lingering Stop button / hidden-tab UI freeze!
        //    (4s is >20x longer than the ~150ms gap before `<blindbox_ops>` starts after `<update_plan>`.)
        const isOldObserved = opts.ignoreText !== undefined && lastObservedText === opts.ignoreText;
        const fastThreshold = lastObservedText.includes("</blindbox_request>") ? 150 : 250;
        const textQuietMs = now - lastTextChangeAt;
        const readyForStrictResolve =
          !isOldObserved &&
          !hasUnclosedProtocolTag &&
          lastObservedText.length > 0 &&
          ((!hasGenuineStopButton && !netActive && textQuietMs >= fastThreshold) ||
            textQuietMs >= 4_000);
        if (readyForStrictResolve) {
          const strictDone = parseWorkerResponse(
            lastObservedText,
            opts.jobId,
            opts.delimiterNonce,
            false
          );
          if (strictDone.kind !== "incomplete") {
            finish({ kind: "parsed", result: strictDone });
            return;
          }
        }

        // Fast Large-Response Rescue (ONLY when NO genuine Stop button, NO live network stream,
        // and NO unclosed protocol tag — prevents false-positive mdc-button hangs without ever
        // amputating a live Neon High / processSession multi-file generation!)
        if (
          !isOldObserved &&
          !netActive &&
          !hasGenuineStopButton &&
          !hasUnclosedProtocolTag &&
          lastObservedText.length >= 200 &&
          now - lastTextChangeAt >= 18_000
        ) {
          const relaxedStuck = parseWorkerResponse(
            lastObservedText,
            opts.jobId,
            opts.delimiterNonce,
            true,
            true
          );
          if (relaxedStuck.kind !== "incomplete") {
            finish({ kind: "parsed", result: relaxedStuck });
            return;
          }
          const hasStaleOrTruncatedXml =
            /<\/?(?:blindbox_(?:ops|request|summary|error)|file_write|file_patch)\b/i.test(
              lastObservedText
            ) ||
            (/\bnonce="(bbx_[0-9a-f]{8})"/i.test(lastObservedText) &&
              !lastObservedText.includes(opts.delimiterNonce));
          if (
            opts.malformedGraceMs === undefined &&
            now - lastTextChangeAt >= 26_000 &&
            !hasStaleOrTruncatedXml
          ) {
            const rescued = lastObservedText
              .replace(/^[\s\S]*?<blindbox_out\b[^>]*>/i, "")
              .replace(/<\/blindbox_out>[\s\S]*$/i, "")
              .replace(/<blindbox_summary\b[\s\S]*$/i, "")
              .trim();
            if (rescued.length >= 200) {
              finish({
                kind: "parsed",
                result: {
                  kind: "success",
                  artifact: rescued,
                  summary: "",
                },
              });
              return;
            }
          }
        }
        // v3.6.4 False-Streaming Stall Guard (ONLY when NO genuine Stop button is active!):

        if (
          opts.netTap !== undefined &&
          !hasGenuineStopButton &&
          !netActive &&
          !netDone &&
          netBytes === 0 &&
          netThinkingChars === 0 &&
          lastObservedText.length === 0
        ) {
          if (now - startedAt >= 15_000 && unsentRetryCount === 0 && opts.onRetryUnsent) {
            unsentRetryCount = 1;
            try {
              opts.onRetryUnsent();
            } catch {
              // ignore
            }
          }
          if (now - startedAt >= 35_000 && now - lastAnyDomMutationAt >= 20_000) {
            finish({
              kind: "alert",
              alert: {
                reason: "STREAM_STALL",
                detail: `False-streaming stall (stream=true, no stop btn, net=idle, respLen=0 after ${Math.round((now - startedAt) / 1000)}s); ${opts.getDiag?.() ?? ""}`,
              },
            });
            return;
          }
        }
        // Thinking-Aware Anti-Hang guard (v3.8.0):
        // - Tracks `lastSubstantiveSignalAt` (real response text, live thinking headline updates, or
        //   non-noop >80B processSession chunks) separately from raw `lastAnyDomMutationAt`.
        // - Performs a strictly read-only 0-quota GET `/app/<cid>` SSR rescue check at 150s of
        //   substantive silence without interrupting the live stream.
        // - Distinguishes live `/app/<cid>` deep-thinking turns (where Neon High legitimately thinks
        //   6-10+ minutes with Stop button active -> allow 720s quiet / 780s hard / 1800s ceiling!)
        //   from pre-conversation bare `/app` dead spinners (fail over at 300s).
        const curHrefNow = targetWin?.location?.href || "";
        const isLiveGeminiConvUrl = /gemini\.google\.com\/app\/[a-zA-Z0-9_-]{6,}/.test(curHrefNow);
        // Live deep-thinking detection:
        // On Gemini 4 Turn 0, Neon High frequently thinks 60-240s+ BEFORE pushing `/app/<cid>` to
        // the address bar or emitting its first response token. As long as a genuine `StreamGenerate`
        // HTTP request is STILL OPEN (`genActive`), OR `/app/<cid>` / `netCid` / live thinking text
        // is present, NEVER kill the turn early!
        // Only classify bare `/app` as potentially stuck when NO `StreamGenerate` is open (`!genActive`),
        // NO `netCid`, NO thinking, and NO text — and even then wait 240s/300s while Stop button is mounted.
        const isConfirmedLiveThinking =
          isLiveGeminiConvUrl ||
          genActive ||
          netCid.length > 0 ||
          netThinkingChars > 0 ||
          lastDomThinkingSig.length > 0;
        const isStuckBareGeminiApp =
          curHrefNow.includes("gemini.google.com/app") &&
          !isConfirmedLiveThinking &&
          netText.length === 0 &&
          lastObservedText.length === 0 &&
          !netActive;
        const zeroQuietLimitMs = hasGenuineStopButton
          ? isStuckBareGeminiApp
            ? opts.isDeepThinking
              ? 420_000
              : 210_000
            : 720_000
          : 120_000;
        const zeroTotalLimitMs = hasGenuineStopButton
          ? isStuckBareGeminiApp
            ? opts.isDeepThinking
              ? 600_000
              : 260_000
            : 1_800_000
          : 240_000;
        if (hasGenuineStopButton && lastObservedText.length === 0) {
          if (now - lastRenderNudgeAt >= 3_000) {
            lastRenderNudgeAt = now;
            nudgeHiddenTabRender();
            const liveDomThink = extractDomThinkingText();
            if (liveDomThink.length > 0 && liveDomThink !== lastDomThinkingSig) {
              lastDomThinkingSig = liveDomThink;
              lastSubstantiveSignalAt = now;
            }
          }
          const elapsedThinkingMs = now - startedAt;
          const quietSubstantiveMs = now - lastSubstantiveSignalAt;
          const curHref = targetWin?.location?.href || "";
          // Periodic 0-quota read-only `hNvQHb` / GET `/app/<cid>` render-freeze rescue:
          const cidStartMs = netCid ? 25_000 : 30_000;
          const cidQuietMs = netCid ? 18_000 : 20_000;
          const cidIntervalMs = 25_000;
          if (
            !cidFetchInFlight &&
            cidFetchAttempts < 24 &&
            curHref.includes("gemini.google.com") &&
            quietSubstantiveMs >= cidQuietMs &&
            elapsedThinkingMs >= cidStartMs &&
            (lastCidFetchAt === 0 || now - lastCidFetchAt >= cidIntervalMs)
          ) {
            triggerCidRecovery("mid_stream");
          }
          if (
            now - lastThinkingPulseAt >= 10_000 &&
            typeof chrome !== "undefined" &&
            chrome.runtime?.sendMessage
          ) {
            lastThinkingPulseAt = now;
            const elapsedSec = Math.max(1, Math.round((now - startedAt) / 1000));
            try {
              void chrome.runtime.sendMessage({
                type: "STREAM_PROGRESS",
                job_id: opts.jobId,
                text_preview: "",
                thinking_chars: netThinkingChars,
                total_chars: 0,
                thinking_sec: elapsedSec,
                status_label: `Thinking… (${elapsedSec}s)`,
              });
            } catch {
              // ignore runtime errors
            }
          }
        }
        const domQuietFloorMs = hasGenuineStopButton ? 30_000 : 20_000;
        const hardSigQuietLimitMs = zeroQuietLimitMs + 60_000;
        // v3.9.0 / v4.0.0 Dead GraphQL Socket Fast-Fail:
        // When Gemini 4 React/StyleX `executeGraphqlStream` stops delivering new wire bytes with 0
        // answer chars (either never streamed OR froze mid-thinking after a burst — e.g. 548KB frozen
        // for 180s+ while DOM spinner ticks every 30s), fail over cleanly instead of hanging 720s!
        const deadGqlSocketLimitMs = opts.isUltraDeepThinking ? 220_000 : 140_000;
        const deadGqlMidThinkLimitMs = opts.isUltraDeepThinking ? 180_000 : 110_000;
        const deadGraphqlSocket =
          genActive &&
          genEndpoint === "executeGraphqlStream" &&
          genLastByteAt > 0 &&
          lastObservedText.length === 0 &&
          netText.length === 0 &&
          ((netThinkingChars === 0 &&
            lastDomThinkingSig.length <= 12 &&
            now - lastAnyDomMutationAt >= 60_000 &&
            now - genLastByteAt >= deadGqlSocketLimitMs &&
            now - startedAt >= deadGqlSocketLimitMs) ||
            (now - genLastByteAt >= deadGqlMidThinkLimitMs &&
              now - lastSubstantiveSignalAt >= deadGqlMidThinkLimitMs &&
              now - startedAt >= deadGqlMidThinkLimitMs));
        // v4.0.0 Dead Classic Angular `processSession` Zombie Fast-Fail:
        // When Gemini Classic returns only the initial 152-267B conversation ACK over `processSession`
        // (`netBytes <= 1_024`) and NEVER mounts `<model-response>` (`mr=0`) or streams thinking/answer
        // tokens, the spinner still mutates the DOM every ~25s (`domQuiet` never reaches 30s) so
        // `zeroQuietLimitMs` (720s) would otherwise hang 12-13 minutes! Real silent Neon High turns
        // begin delivering by 45-215s, so 240s (Ultra) / 110s (Deep) / 65s (Fast/Low) safely preserves
        // legitimate deep thinking while cutting dead zombie hangs by ~9 minutes.
        const deadProcessSessionLimitMs =
          opts.deadProcessSessionLimitMs ??
          (opts.isUltraDeepThinking ? 240_000 : opts.isDeepThinking ? 150_000 : 90_000);
        const deadProcessSessionSocket =
          opts.netTap !== undefined &&
          !netDone &&
          !genActive &&
          ((netActive && netEndpoint === "processSession") ||
            (hasGenuineStopButton && netCid.length > 0 && (netEndpoint === "processSession" || netEndpoint === ""))) &&
          netBytes <= 1_024 &&
          lastObservedText.length === 0 &&
          netText.length === 0 &&
          netThinkingChars === 0 &&
          lastDomThinkingSig.length <= 12 &&
          now - lastSubstantiveSignalAt >= deadProcessSessionLimitMs &&
          now - startedAt >= deadProcessSessionLimitMs &&
          (() => {
            try {
              const d = adapter.getResponseContainer()?.ownerDocument;
              return !d || d.querySelectorAll("model-response").length === 0;
            } catch {
              return true;
            }
          })();
        // v4.0.0 Classic Angular Stalled-Submit Fast-Fail:
        // On Classic Angular Gemini 4, prompt submit fires async `batchexecute:PCck7e` (~700ms) and
        // responses arrive over persistent `processSession`. Give fast/low models 60s, medium 95s,
        // and ultra-deep thinking (`Neon High`, `Carbon`, `Opus`) 180s before failing over on bare
        // `/app` with mr=0 — prevents cutting off legitimate >85s Neon High deep-thinking turns!
        const angularQuietLimitMs = opts.isUltraDeepThinking
          ? 170_000
          : opts.isDeepThinking
            ? 85_000
            : 55_000;
        const angularElapsedLimitMs = opts.isUltraDeepThinking
          ? 180_000
          : opts.isDeepThinking
            ? 95_000
            : 65_000;
        const classicAngularDroppedSubmit =
          opts.netTap !== undefined &&
          hasGenuineStopButton &&
          !isLiveGeminiConvUrl &&
          netCid.length === 0 &&
          curHrefNow.includes("gemini.google.com/app") &&
          !genActive &&
          genBytes === 0 &&
          !netActive &&
          !netDone &&
          netText.length === 0 &&
          netThinkingChars === 0 &&
          lastObservedText.length === 0 &&
          now - lastAnyDomMutationAt >= angularQuietLimitMs &&
          now - startedAt >= angularElapsedLimitMs &&
          (() => {
            try {
              const d = adapter.getResponseContainer()?.ownerDocument;
              return Boolean(
                d &&
                  d.querySelector("div.query-text, user-query") &&
                  d.querySelectorAll("model-response").length === 0
              );
            } catch {
              return false;
            }
          })();
        // v4.0.0 Dead Zero-Network Stream Fast-Fail:
        // Only fires when Google NEVER confirmed conversation creation (`netCid.length === 0` and
        // `!isLiveGeminiConvUrl`) AND no active network channel exists. Once Google returns `c_<hex>`
        // over `processSession`/`executeGraphqlStream`, the turn is live server-side and respects
        // the full deep-thinking budget (`zeroQuietLimitMs`) without premature failovers!
        const deadZeroNetLimitMs = opts.isUltraDeepThinking ? 180_000 : 90_000;
        const deadZeroNetStream =
          opts.netTap !== undefined &&
          hasGenuineStopButton &&
          !isLiveGeminiConvUrl &&
          netCid.length === 0 &&
          !netActive &&
          !netDone &&
          netText.length === 0 &&
          netThinkingChars === 0 &&
          lastObservedText.length === 0 &&
          now - lastSubstantiveSignalAt >= deadZeroNetLimitMs &&
          now - startedAt >= deadZeroNetLimitMs;
        const zeroRespFrozen =
          deadGraphqlSocket ||
          deadProcessSessionSocket ||
          classicAngularDroppedSubmit ||
          deadZeroNetStream ||
          (lastObservedText.length === 0 &&
            ((now - lastSubstantiveSignalAt >= zeroQuietLimitMs &&
              now - lastAnyDomMutationAt >= domQuietFloorMs &&
              now - startedAt >= zeroQuietLimitMs) ||
              (now - lastSubstantiveSignalAt >= hardSigQuietLimitMs &&
                now - startedAt >= hardSigQuietLimitMs) ||
              now - startedAt >= zeroTotalLimitMs));
        // v3.8.0 / v4.0.0: Once non-empty response text has started arriving, measure stagnation by
        // `lastTextChangeAt` — EXCEPT when `processSession`/`executeGraphqlStream` is actively
        // receiving wire bytes (e.g. a 10-15 MB Canvas-hijacked stream where DOM `respLen` is frozen
        // at 7-11 KB while `netBytes` climbs by ~1 MB every 10s!).
        const activelyReceivingWireBytes =
          netActive && now - lastSubstantiveSignalAt < 45_000;
        const nonEmptyFrozenLimitMs = hasGenuineStopButton ? 240_000 : 90_000;
        const nonEmptyFrozen =
          !activelyReceivingWireBytes &&
          lastObservedText.length > 0 &&
          now - lastTextChangeAt >= nonEmptyFrozenLimitMs;
        if (zeroRespFrozen || nonEmptyFrozen) {
          const relaxedDone = parseWorkerResponse(
            lastObservedText,
            opts.jobId,
            opts.delimiterNonce,
            true
          );
          if (relaxedDone.kind !== "incomplete") {
            finish({ kind: "parsed", result: relaxedDone });
            return;
          }
          adapter.clickStopButton?.();
          const netDiag = opts.netTap?.getRecentDiag?.() ?? "";
          const stopTag = (() => {
            try {
              const d = adapter.getResponseContainer()?.ownerDocument;
              const sEl = d?.querySelector<HTMLElement>(
                'button.stop, button[aria-label*="Stop" i], button[aria-label*="Ngừng" i], button[aria-label*="Dừng" i], [role="button"][aria-label*="Stop" i], [role="button"][aria-label*="Ngừng" i], [role="button"][aria-label*="Dừng" i], mat-icon[fonticon="stop"]'
              );
              if (sEl) {
                return `${sEl.tagName.toLowerCase()}[${(sEl.getAttribute("aria-label") ?? sEl.textContent ?? "").trim().slice(0, 24)}]`;
              }
            } catch {
              // ignore
            }
            return hasGenuineStopButton ? "diag-stop" : "none";
          })();
          const domDiagOnStall = adapter.getMainDomDiag?.() ?? "";
          finish({
            kind: "alert",
            alert: {
              reason: "STREAM_STALL",
              detail: `Stream stalled (respLen=${lastObservedText.length}, domQuiet=${Math.round((now - lastAnyDomMutationAt) / 1000)}s, sigQuiet=${Math.round((now - lastSubstantiveSignalAt) / 1000)}s, href=${curHrefNow.slice(-42)}, netEp=${netEndpoint || "none"}, netB=${netBytes}, netAct=${netActive}, netDone=${netDone}, genAct=${genActive}, genEp=${genEndpoint || "none"}, genB=${genBytes}, genDone=${genDone}, stop=${stopTag}${netDiag ? `, netDiag=${netDiag}` : ""}${domDiagOnStall ? `, dom=${domDiagOnStall}` : ""}); ${opts.getDiag?.() ?? ""}`,
            },
          });
        }
        return;
      }

      // Stream just transitioned true -> false: nudge hidden DOM to flush, reset post-stream
      // quiet clock (critical for 2-3m Canvas-hijacked streams where `lastMutationAt` froze early!),
      // read immediately & resolve in 0ms if strict tags are already complete!
      if (wasStreaming) {
        wasStreaming = false;
        streamEndedAt = now;
        lastMutationAt = now;
        dirty = false;
        lastExtractAt = now;
        nudgeHiddenTabRender();
        const endText = adapter.getLatestResponseText(opts.delimiterNonce);
        if (opts.ignoreText === undefined || endText !== opts.ignoreText) {
          // Monotonic watermark: never regress non-empty text back to "" or a UI status/code-badge chip
          // or collapse a large Canvas-hijacked stream down to a tiny disclaimer/tail!
          if (
            endText.trim().length > 0 &&
            !isUiStatusChromeText(endText) &&
            !isGeminiUiChipText(endText) &&
            !isDestructiveDomRegression(lastObservedText, endText) &&
            endText !== lastObservedText
          ) {
            lastObservedText = endText;
            lastMutationAt = now;
            resetInactivityTimeout();
          }
          // v4.1.0: Check pristine NetTap raw wire FIRST before settling from KaTeX-rendered DOM!
          if (netText.trim().length > 0 && tryResolveFromNetTap(netDone)) {
            return;
          }
          const instantStrict = parseWorkerResponse(
            lastObservedText,
            opts.jobId,
            opts.delimiterNonce,
            false
          );
          if (instantStrict.kind !== "incomplete") {
            const best = preferPristineNetTap(lastObservedText, instantStrict, false);
            finish({ kind: "parsed", result: best.result }, best.source);
            return;
          }
        }
      }

      // Periodic Render-Nudge every 2.2s if post-stream text is still empty/unrendered on a hidden Chrome tab
      if (now - lastRenderNudgeAt >= 2_200 && (hasEverStreamed || netDone || lastObservedText.trim().length === 0)) {
        lastRenderNudgeAt = now;
        nudgeHiddenTabRender();
      }

      // v1.1.3 Fast-Fail Silent Submit Drop Detector (15s + 1-shot re-submit instead of 90s blind wait!):
      // Only fires when NetTap is active (or silentDropDetectMs explicitly set) AND ZERO network request
      // was ever sent (netActive=false, netDone=false, hasEverStreamed=false) AND composer is already empty.
      const silentDropCheckEnabled =
        opts.netTap !== undefined || opts.silentDropDetectMs !== undefined;
      if (
        silentDropCheckEnabled &&
        !wasStreaming &&
        !hasEverStreamed &&
        !netActive &&
        !netDone &&
        now - startedAt >= silentDropMs
      ) {
        const noNewOutputYet =
          lastObservedText.trim().length === 0 ||
          isSameAsIgnored(lastObservedText);
        if (noNewOutputYet) {
          const inpNow = adapter.getInputElement();
          const curInLen = inpNow
            ? ((inpNow as HTMLTextAreaElement).value ?? inpNow.textContent ?? "").trim().length
            : 0;
          if (curInLen === 0) {
            if (!silentDropRetried && opts.onSilentDropRetry) {
              silentDropRetried = true;
              silentDropRetryInFlight = true;
              silentDropRetryAt = now;
              try {
                void Promise.resolve(opts.onSilentDropRetry())
                  .catch(() => {})
                  .finally(() => {
                    silentDropRetryInFlight = false;
                    silentDropRetryAt = Date.now();
                  });
              } catch {
                silentDropRetryInFlight = false;
                silentDropRetryAt = Date.now();
              }
              return;
            }
            if (silentDropRetryInFlight) {
              return;
            }
            if (!opts.onSilentDropRetry || now - silentDropRetryAt >= silentDropPostRetryMs) {
              const sec = Math.max(1, Math.round((now - startedAt) / 1000));
              const netDiag = opts.netTap?.getRecentDiag?.() ?? "";
              const netDiagSuffix = netDiag ? `; unmatchedNet=[${netDiag.slice(0, 140)}]` : "";
              finish({
                kind: "alert",
                alert: {
                  reason: "STREAM_STALL",
                  detail: `Silent submit drop: no network request or response after ${sec}s (retried=${silentDropRetried}); ${opts.getDiag?.() ?? ""}${netDiagSuffix}`,
                },
              });
              return;
            }
          }
        }
      }

      // Not streaming: read DOM when dirty or periodically until settled
      if (dirty || now - lastExtractAt >= 220) {
        dirty = false;
        lastExtractAt = now;
        const currentText = adapter.getLatestResponseText(opts.delimiterNonce);
        if (isSameAsIgnored(currentText)) {
          if (!wasStreaming && now - startedAt >= 90_000) {
            finish({
              kind: "alert",
              alert: {
                reason: "STREAM_STALL",
                detail: `Follow-up turn saw no new response after 90s (stuck on previous turn text); ${opts.getDiag?.() ?? ""}`,
              },
            });
          }
          return;
        }
        // Monotonic watermark: accept non-empty non-status updates; never erase captured text with "" or UI chips
        // or collapse a large Canvas-hijacked `<blindbox_ops>` stream down to a tiny footer!
        if (
          currentText.trim().length > 0 &&
          !isUiStatusChromeText(currentText) &&
          !isGeminiUiChipText(currentText) &&
          !isDestructiveDomRegression(lastObservedText, currentText) &&
          currentText !== lastObservedText
        ) {
          lastObservedText = currentText;
          lastMutationAt = now;
          resetInactivityTimeout();
          return;
        }
      }

      if (isSameAsIgnored(lastObservedText)) {
        if (!wasStreaming && now - startedAt >= 90_000) {
          finish({
            kind: "alert",
            alert: {
              reason: "STREAM_STALL",
              detail: `Follow-up turn saw no new response after 90s; ${opts.getDiag?.() ?? ""}`,
            },
          });
        }
        return;
      }

      const quietElapsed = now - lastMutationAt;
      // v4.0.0 Post-Stream Clock: on long Canvas-hijacked streams where DOM text stopped mutating
      // minutes before streaming ended, NEVER let stale `lastMutationAt` trip `FORMAT_ERROR` or
      // plain-text rescue at 0.9s post-stream before `hNvQHb` retry schedule completes!
      const postStreamElapsed =
        streamEndedAt > 0 ? Math.min(quietElapsed, Math.max(0, now - streamEndedAt)) : quietElapsed;

      // Fast-Path Strict Completion: if valid closed tags already match exact job_id & nonce, resolve after just 250ms!
      if (quietElapsed >= fastSettleMs) {
        const strictParsed = parseWorkerResponse(
          lastObservedText,
          opts.jobId,
          opts.delimiterNonce,
          false
        );
        if (strictParsed.kind !== "incomplete") {
          const best = preferPristineNetTap(lastObservedText, strictParsed, false);
          finish({ kind: "parsed", result: best.result }, best.source);
          return;
        }
      }

      if (quietElapsed < debounceMs) {
        return;
      }

      // Immediate transient Gemini error detection once non-streaming text settles for debounceMs
      // (enables instant in-place Regenerate/Redo self-heal without waiting 6s+!).
      const settledCandidate = lastObservedText.trim();
      if (
        settledCandidate.length > 0 &&
        settledCandidate.length < 260 &&
        !isSameAsIgnored(settledCandidate) &&
        GEMINI_TRANSIENT_ERROR_RE.test(settledCandidate)
      ) {
        finish({
          kind: "alert",
          alert: {
            reason: "UPSTREAM_ERROR",
            detail: `Gemini returned transient server error (auto-retry): "${settledCandidate.slice(0, 140)}"`,
          },
        });
        return;
      }

      // Relaxed Fallback after 1.0s quiet: accept valid closed tags even if LLM omitted summary, drifted nonce/job_id,
      // or emitted bare <file_write>/<file_patch> without <blindbox_ops> wrapper
      if (quietElapsed >= Math.max(debounceMs, 1000)) {
        const relaxedParsed = parseWorkerResponse(
          lastObservedText,
          opts.jobId,
          opts.delimiterNonce,
          true
        );
        if (relaxedParsed.kind !== "incomplete") {
          const best = preferPristineNetTap(lastObservedText, relaxedParsed, true);
          finish({ kind: "parsed", result: best.result }, best.source);
          return;
        }
        // If nonce-scoped extraction missed a drifted-nonce / bare-<file_write> final turn after stream ended,
        // probe the latest turn unconditionally (strictly rejecting opts.ignoreText so old turns never shadow!)
        if (
          (hasEverStreamed && streamEndedAt > 0 && now - streamEndedAt >= 2000) ||
          (netDone && quietElapsed >= 1500) ||
          (opts.ignoreText === undefined && !opts.netTap && quietElapsed >= 3000)
        ) {
          const latestUnscoped = adapter.getLatestResponseText();
          if (
            latestUnscoped.trim().length > 0 &&
            !isSameAsIgnored(latestUnscoped)
          ) {
            const rescued = parseWorkerResponse(
              latestUnscoped,
              opts.jobId,
              opts.delimiterNonce,
              true
            );
            if (rescued.kind !== "incomplete") {
              finish({ kind: "parsed", result: rescued });
              return;
            }
          }
        }
      }

      // v4.0.0 Post-Stream 0-Quota `hNvQHb` Full-Response Rescue (Canvas-Hijack Proof!):
      // Progressive retry schedule after stream ends (`0.8s -> 2.5s -> 5.0s -> 8.5s -> 13.0s`,
      // up to 5 attempts) so Google has plenty of time to commit massive 10-15 MB Canvas turns
      // into `hNvQHb` before `FORMAT_ERROR` or plain-text rescue is EVER allowed to fire!
      const postStreamScheduleMs = [800, 2_500, 5_000, 8_500, 13_000];
      const curHrefPost = targetWin?.location?.href || "";
      const canRunPostStreamCid =
        (hasEverStreamed || netDone) &&
        curHrefPost.includes("gemini.google.com") &&
        typeof targetWin?.fetch === "function" &&
        (netCid.length > 0 || /\/app\/[a-zA-Z0-9_-]{6,}/.test(curHrefPost));
      if (canRunPostStreamCid && postStreamCidAttempts < postStreamScheduleMs.length) {
        const nextDelayMs = postStreamScheduleMs[postStreamCidAttempts];
        const postBaseMs = streamEndedAt > 0 ? Math.max(0, now - streamEndedAt) : postStreamElapsed;
        const minGapOk = lastPostStreamCidAt === 0 || now - lastPostStreamCidAt >= 1_500;
        if (postBaseMs >= nextDelayMs && minGapOk) {
          if (triggerCidRecovery("post_stream")) {
            return;
          }
        }
        // Hold off FORMAT_ERROR / plain-text rescue while post-stream `hNvQHb` rescue retries are pending!
        if (postBaseMs < postStreamScheduleMs[postStreamScheduleMs.length - 1] + 2_000) {
          return;
        }
      }
      if (cidFetchInFlight) {
        return;
      }

      // Fail-fast if stream settled with non-empty text but malformed/missing closing tags.
      // On weak networks, if an opening <blindbox_*> tag is already present, grant extra stall grace before failing.
      const hasOpenedBlindboxTag =
        /<blindbox_(?:out|ops|request|error)\b/i.test(lastObservedText);
      const effectiveGraceMs =
        hasOpenedBlindboxTag && opts.malformedGraceMs === undefined
          ? 45_000
          : malformedGraceMs;

      // Production plain-text rescue: if Gemini finished streaming a clean plain-text/Markdown answer
      // (no unclosed XML tags) and stayed quiet for >= 4s, accept it instead of wasting 3 retries on FORMAT_ERROR!
      // (Skipped when caller explicitly sets a short malformedGraceMs, e.g. strict protocol unit tests.)
      if (
        opts.malformedGraceMs === undefined &&
        !hasOpenedBlindboxTag &&
        postStreamElapsed >= 4_000 &&
        (hasEverStreamed || postStreamElapsed >= 6_000)
      ) {
        const plainCandidate =
          lastObservedText.trim().length > 0
            ? lastObservedText.trim()
            : adapter.getLatestResponseText().trim();
        const isOld =
          opts.ignoreText !== undefined && plainCandidate === opts.ignoreText.trim();
        const hasPartialXml =
          /<\/?(?:blindbox_|file_write|file_patch|read_file|grep_search|run_cmd|mcp_call|spawn_worker)\b/i.test(
            plainCandidate
          ) ||
          (/\bnonce="(bbx_[0-9a-f]{8})"/i.test(plainCandidate) &&
            !plainCandidate.includes(opts.delimiterNonce));
        const isTransientServerErr =
          plainCandidate.length < 260 && GEMINI_TRANSIENT_ERROR_RE.test(plainCandidate);
        if (isTransientServerErr && !isOld) {
          finish({
            kind: "alert",
            alert: {
              reason: "UPSTREAM_ERROR",
              detail: `Gemini returned transient server error (auto-retry): "${plainCandidate.slice(0, 140)}"`,
            },
          });
          return;
        }
        const isGenericRefusal =
          plainCandidate.length < 260 && GENERIC_REFUSAL_RE.test(plainCandidate);
        if (
          plainCandidate.length > 0 &&
          !isUiStatusChromeText(plainCandidate) &&
          !isGeminiUiChipText(plainCandidate) &&
          !isGeminiWelcomeOrNavigationChrome(plainCandidate) &&
          !isOld &&
          !hasPartialXml &&
          !isGenericRefusal
        ) {
          finish({
            kind: "parsed",
            result: {
              kind: "success",
              artifact: plainCandidate,
              summary: "",
            },
          });
          return;
        }
      }

      if (
        lastObservedText.trim().length > 0 &&
        postStreamElapsed >= debounceMs + effectiveGraceMs
      ) {
        finish({
          kind: "malformed",
          detail: `Worker finished streaming without valid blindbox_out/blindbox_ops/blindbox_request delimiter tags (len=${lastObservedText.length}, snip=${JSON.stringify(lastObservedText.replace(/\s+/g, " ").slice(0, 120))})`,
        });
        return;
      }

      // Fast unscoped probe 1.5s after stream ends if nonce-scoped text is still empty:
      // - Catches generic Gemini refusal in 1.5s (instead of waiting 25s!)
      // - Immediately rescues drifted-nonce XML or adopts plain-text response
      if (
        hasEverStreamed &&
        streamEndedAt > 0 &&
        lastObservedText.trim().length === 0 &&
        now - streamEndedAt >= 1_500
      ) {
        const latestUnscoped = adapter.getLatestResponseText().trim();
        const isOldUnscoped =
          opts.ignoreText !== undefined && latestUnscoped === opts.ignoreText.trim();
        if (latestUnscoped.length > 0 && !isOldUnscoped) {
          const isTransient =
            latestUnscoped.length < 320 && GEMINI_TRANSIENT_ERROR_RE.test(latestUnscoped);
          if (isTransient) {
            finish({
              kind: "alert",
              alert: {
                reason: "UPSTREAM_ERROR",
                detail: `Gemini returned transient server error (auto-retry): "${latestUnscoped.slice(0, 140)}"`,
              },
            });
            return;
          }
          const isRefusal =
            latestUnscoped.length < 260 && GENERIC_REFUSAL_RE.test(latestUnscoped);
          if (isRefusal) {
            finish({
              kind: "malformed",
              detail: `Model emitted generic refusal without XML protocol tags (snip=${JSON.stringify(latestUnscoped.replace(/\s+/g, " ").slice(0, 160))})`,
            });
            return;
          }
          const rescuedNow = parseWorkerResponse(
            latestUnscoped,
            opts.jobId,
            opts.delimiterNonce,
            true
          );
          if (rescuedNow.kind !== "incomplete") {
            finish({ kind: "parsed", result: rescuedNow });
            return;
          }
          lastObservedText = latestUnscoped;
          lastMutationAt = now;
          return;
        }
        const stoppedBanner = (adapter.getResponseContainer().textContent ?? "").toLowerCase();
        if (
          stoppedBanner.includes("bạn đã dừng câu trả lời này") ||
          stoppedBanner.includes("you stopped this response")
        ) {
          finish({
            kind: "alert",
            alert: {
              reason: "STREAM_STALL",
              detail: `Stream was stopped before any output arrived (stopped-response banner); ${opts.getDiag?.() ?? ""}`,
            },
          });
          return;
        }
      }

      // Fail-fast if Gemini genuinely finished streaming (and processSession WebChannel is idle)
      // yet response extractor still saw 0 chars.
      // v3.8.0: Ignore brief early submit flickers (<5s after submit) by granting 65s grace on early
      // flickers, AND never kill while Gemini 4 DOM still shows active thinking / "Answer now" pill!
      const emptyStreamGraceMs =
        streamEndedAt > 0 && streamEndedAt - startedAt < 5_000 ? 65_000 : 35_000;
      if (
        hasEverStreamed &&
        !netActive &&
        streamEndedAt > 0 &&
        lastObservedText.trim().length === 0 &&
        now - streamEndedAt >= emptyStreamGraceMs
      ) {
        const liveThinkNow = extractDomThinkingText();
        if (liveThinkNow.length > 0) {
          streamEndedAt = now;
          lastSubstantiveSignalAt = now;
          emitLiveStreamPreview("", Math.max(netThinkingChars, liveThinkNow.length), true);
          return;
        }
        // Final 0-quota `hNvQHb` rescue guard before ever throwing STREAM_STALL on a completed multi-KB wire stream
        if (
          canRunPostStreamCid &&
          netBytes >= 2_000 &&
          postStreamCidAttempts === 0 &&
          triggerCidRecovery("post_stream")
        ) {
          return;
        }
        const domDiag = adapter.getMainDomDiag?.() ?? "";
        finish({
          kind: "alert",
          alert: {
            reason: "STREAM_STALL",
            detail: `Stream completed but extracted response text remained empty after ${Math.round(emptyStreamGraceMs / 1000)}s; ${opts.getDiag?.() ?? ""}${domDiag ? `; ${domDiag}` : ""}`,
          },
        });
        return;
      }

      // Dead-Submit Fast-Fail (35s): if a Chrome tab never started streaming, thinking, or receiving
      // any network bytes after 35s, fail fast so C3 Auto-Failover re-routes to a healthy profile in 35s instead of 600s!
      if (
        !hasEverStreamed &&
        !wasStreaming &&
        !netActive &&
        !netDone &&
        netBytes === 0 &&
        netThinkingChars === 0 &&
        lastObservedText.trim().length === 0 &&
        !adapter.isStreaming() &&
        now - startedAt >= 35_000
      ) {
        const netDiag = opts.netTap?.getRecentDiag?.() ?? "";
        const netDiagSuffix = netDiag ? `; unmatchedNet=[${netDiag.slice(0, 140)}]` : "";
        finish({
          kind: "alert",
          alert: {
            reason: "STREAM_STALL",
            detail: `Dead submit — no stream or network activity after 35s (fast failover); ${opts.getDiag?.() ?? ""}${netDiagSuffix}`,
          },
        });
      }
    };

    pollTimer = setInterval(evaluate, pollIntervalMs);
    // Keep MV3 Service Worker awake & emit live X-Ray diagnostics during Gemini streaming/thinking
    if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
      keepaliveTimer = setInterval(() => {
        try {
          const inp = adapter.getInputElement();
          const inLen = inp
            ? ((inp as HTMLTextAreaElement).value ?? inp.textContent ?? "").trim().length
            : -1;
          const epTag = netEndpoint ? `${netEndpoint}:` : "";
          const netTag = netDone
            ? `net=${epTag}${netText.length}c/${netThinkingChars}th/DONE`
            : netActive
              ? `net=${epTag}${netText.length}c/${netThinkingChars}th/${netBytes}B/LIVE`
              : "net=idle";
          const docNow = adapter.getResponseContainer()?.ownerDocument;
          let mrTag = "";
          try {
            if (docNow) {
              const mrs = docNow.querySelectorAll("model-response");
              const lastMr = mrs.length > 0 ? mrs[mrs.length - 1] : null;
              const mrLen = lastMr ? (lastMr.textContent ?? "").trim().length : 0;
              const mcs = docNow.querySelectorAll("model-response message-content, message-content");
              const lastMc = mcs.length > 0 ? mcs[mcs.length - 1] : null;
              const mcLen = lastMc ? (lastMc.textContent ?? "").trim().length : 0;
              const thLen = extractDomThinkingText().length;
              const dqSec = Math.round((Date.now() - lastAnyDomMutationAt) / 1000);
              const sqSec = Math.round((Date.now() - lastSubstantiveSignalAt) / 1000);
              mrTag = `;mr=${mrs.length}/${mrLen};mc=${mcLen};th=${thLen};dq=${dqSec}s;sq=${sqSec}s`;
            }
          } catch {
            // ignore diag read error
          }
          const gqlDiagRaw = opts.netTap?.getRecentDiag?.() ?? "";
          const hasWireDiag = /(?:gql_wire|ps_get|psPost|psFetchPost|HTTP )/i.test(gqlDiagRaw);
          const gqlDiagTag =
            lastObservedText.length === 0 && gqlDiagRaw
              ? hasWireDiag
                ? `;wire=${gqlDiagRaw.slice(0, 180)}`
                : !netActive && !netDone
                  ? `;netDiag=${gqlDiagRaw.slice(-140)}`
                  : ""
              : "";
          const elSec = Math.round((Date.now() - startedAt) / 1000);
          const mainDiagTag =
            lastObservedText.length === 0 && elSec >= 20 && elSec <= 35
              ? `;dom=${(adapter.getMainDomDiag?.() ?? "").slice(0, 320)}`
              : "";
          const diag = `job_wait(${opts.jobId.slice(-6)}):el=${elSec}s;stream=${adapter.isStreaming()};wasStr=${wasStreaming};inLen=${inLen};respLen=${lastObservedText.length}${mrTag};${netTag};cid=${netCid || "none"}${mainDiagTag}${gqlDiagTag};${opts.getDiag?.() ?? ""}`;
          void chrome.runtime.sendMessage({
            type: "CONTENT_KEEPALIVE",
            job_id: opts.jobId,
            diag,
          });
        } catch {
          // ignore if runtime unavailable
        }
      }, 10_000);
    }
    resetInactivityTimeout();

    // v3.8.0: Replay ALL buffered NetTap events from THIS attempt (so `StreamGenerate start` is
    // NEVER lost when a subsequent background `batchexecute` / `processSession` arrives before mount!)
    if (opts.netTap) {
      const bufferedList = opts.netTap.getRecent
        ? opts.netTap.getRecent()
        : opts.netTap.getLatest()
          ? [opts.netTap.getLatest()!]
          : [];
      for (const buffered of bufferedList) {
        if (settled) break;
        if (
          buffered &&
          (typeof buffered.startedAt !== "number" || buffered.startedAt >= startedAt - 5_000)
        ) {
          handleNetTapEvent(buffered);
        }
      }
    }
    if (!settled) {
      evaluate();
    }
  });
}
