import {
  ParsedWorkerResponse,
  parseWorkerResponse,
  sanitizeLiveStreamPreview,
} from "../shared/delimiter";
import {
  AlertCondition,
  isGeminiWelcomeOrNavigationChrome,
  isUiStatusChromeText,
  WorkerDomAdapter,
} from "./domAdapter";
import type { NetTapEvent } from "./netTap";

const GENERIC_REFUSAL_RE =
  /(tôi (?:chỉ )?là một mô hình ngôn ngữ|tôi chỉ được thiết kế để xử lý và tạo ra văn bản|chỉ được thiết kế để xử lý và tạo ra văn bản|tôi không được lập trình để làm điều đó|nằm ngoài (?:khả năng|mục đích)|chỉ có thể tạo văn bản|công nghệ trí tuệ nhân tạo dựa trên văn bản|không thể trợ giúp về điều đó|i(?:'m| am) (?:just )?a (?:large )?language model|designed (?:solely|only) to process and generate text|i(?:'m| am) a text-based ai and can(?:'t| not) (?:assist|help)|i'm having a hard time fulfilling your request|can i help you with something else instead|try something else for you|i(?:'m| am) not programmed to do that|as an ai(?: language model)?, i cannot|outside the purpose for which i was created)/i;

const GEMINI_TRANSIENT_ERROR_RE =
  /(i encountered an error doing what you asked|i'm having a hard time fulfilling your request|can i help you with something else instead|try something else for you|something went wrong\.?\s*(?:please )?try again|an error occurred\.?\s*(?:please )?try again|seem to be encountering an error|couldn't (?:process|generate|complete) (?:your |the )?(?:request|response|file)|tôi gặp lỗi khi thực hiện|gặp sự cố khi thực hiện|tôi đang gặp (?:lỗi|sự cố)|có vẻ (?:tôi )?đang gặp (?:lỗi|sự cố)|đã xảy ra sự cố|bạn có thể thử lại không|đã xảy ra lỗi(?:\s+khi (?:xử lý|thực hiện)|\.|,)?|không thể xử lý yêu cầu|vui lòng thử lại sau|yêu cầu của bạn nằm ngoài khả năng tôi được lập trình|tôi là một mô hình ngôn ngữ nên điều đó nằm ngoài mục đích|tôi chỉ là một công nghệ trí tuệ nhân tạo dựa trên văn bản|tôi chỉ được thiết kế để xử lý và tạo ra văn bản|tôi không thể (?:giúp bạn việc|trợ giúp về) điều đó, vì tôi chỉ là một mô hình ngôn ngữ)/i;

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
  const listeners = new Set<(ev: NetTapEvent) => void>();

  const onMsg = (ev: MessageEvent) => {
    const data = ev?.data as Partial<NetTapEvent> | null;
    if (!data || data.__orbitNetTap !== true) return;
    if (data.kind === "diag") {
      if (typeof data.detail === "string" && data.detail) {
        recentDiag.push(data.detail);
        if (recentDiag.length > 6) recentDiag.shift();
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
    getRecentDiag: () => recentDiag.join(" | "),
    reset: () => {
      latest = null;
      recentEvents.length = 0;
      recentDiag.length = 0;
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
  let netLastEventAt = 0;
  let psLastEventAt = 0;
  let lastStreamEmitAt = 0;
  let lastStreamEmitSig = "";
  let lastEmittedPreview = "";
  let lastEmittedThoughtText = "";
  let lastRenderNudgeAt = startedAt;
  let lastThinkingPulseAt = startedAt;
  let lastCidFetchAt = 0;
  let cidFetchInFlight = false;
  let cidFetchAttempts = 0;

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

    const tryResolveFromNetTap = (isFinal: boolean): boolean => {
      const trimmed = netText.trim();
      if (!trimmed) return false;
      if (isSameAsIgnored(trimmed)) return false;

      // 1. Zero-render instant strict match (resolves in 0ms without waiting for DOM layout!)
      const strict = parseWorkerResponse(trimmed, opts.jobId, opts.delimiterNonce, false);
      if (strict.kind !== "incomplete") {
        finish({ kind: "parsed", result: strict });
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
        });
        return true;
      }
      if (trimmed.length < 260 && GENERIC_REFUSAL_RE.test(trimmed)) {
        finish({
          kind: "malformed",
          detail: `Model emitted generic refusal without XML protocol tags (caught via Zero-Render Stream Tap, snip=${JSON.stringify(trimmed.replace(/\s+/g, " ").slice(0, 160))})`,
        });
        return true;
      }

      const relaxed = parseWorkerResponse(trimmed, opts.jobId, opts.delimiterNonce, true);
      if (relaxed.kind !== "incomplete") {
        finish({ kind: "parsed", result: relaxed });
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
          if (genReqId === null || data.reqId >= genReqId || data.kind === "start") {
            genReqId = data.reqId;
            netReqId = data.reqId;
          }
        }
        genEndpoint = data.endpoint!;
        netEndpoint = data.endpoint!;
      } else if (!genActive && genEndpoint.length === 0) {
        if (typeof data.reqId === "number" && !isRoutineProcessSessionFrame) {
          netReqId = data.reqId;
        }
        if (typeof data.endpoint === "string" && data.endpoint.length > 0 && !isRoutineProcessSessionFrame) {
          netEndpoint = data.endpoint;
        }
      }

      if (isPsEv && !isRoutineProcessSessionFrame) {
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
          if (data.bytes > genBytes) {
            genBytes = data.bytes;
            genLastByteAt = now;
            netBytes = Math.max(netBytes, genBytes);
            if (!composerStillUnsent && data.bytes > 0) {
              lastSubstantiveSignalAt = now;
            }
          }
        } else if (isPsEv) {
          if (!isRoutineProcessSessionFrame) {
            netBytes += Math.max(0, data.bytes);
            if (!composerStillUnsent && data.bytes > 512) {
              lastSubstantiveSignalAt = now;
            }
          }
        } else if (data.bytes > netBytes) {
          netBytes = data.bytes;
        }
      }
      if (Array.isArray(data.conversationCtx) && typeof data.conversationCtx[0] === "string" && data.conversationCtx[0].length > 3) {
        netCid = data.conversationCtx[0];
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
        } else if (!isPsEv) {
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
        } else if (!genActive) {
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

    const finish = (outcome: CompletionOutcome) => {
      if (settled) return;
      settled = true;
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

      const streaming = adapter.isStreaming();
      // Auto-dismiss Gemini onboarding ("Hand off tasks to Gemini") & Connected Apps permission dialogs
      // (avoid scanning every button on the page while streaming cleanly!)
      if (tickCount === 1 || (!streaming && tickCount % 12 === 0)) {
        adapter.tryDismissOnboardingOrConsentDialog?.();
      }
      if (opts.autoApproveTask && adapter.tryAutoApproveTaskPrompt) {
        adapter.tryAutoApproveTaskPrompt();
      }
      const now = Date.now();
      // Persistent Gemini 4 `processSession` WebChannel stays open between turns:
      // decay ONLY `psActive` after 20s of silence — NEVER clear `genActive` while a live
      // `StreamGenerate` / `GenerateContent` HTTP connection is still open and thinking!
      if (psActive && psLastEventAt > 0 && now - psLastEventAt >= 20_000) {
        psActive = false;
      }
      netActive = genActive || psActive;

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
          if (!isOldTurn && !isUiStatusChromeText(streamingText) && streamingText !== lastObservedText) {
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
          // Periodic 0-quota read-only GET /app/<cid> render-freeze rescue:
          // On hidden Chrome tabs (WS_EX_LAYERED alpha=0), React/Angular occasionally freezes
          // UI flush after Google's server already finished generating. Checking /app/<cid>
          // every 25s (after 30s elapsed & 20s quiet, strictly rejecting prompt boilerplate)
          // rescues completed turns in ~25-30s instead of stalling 160-360s!
          if (
            !cidFetchInFlight &&
            cidFetchAttempts < 12 &&
            curHref.includes("gemini.google.com") &&
            quietSubstantiveMs >= 20_000 &&
            elapsedThinkingMs >= 30_000 &&
            (lastCidFetchAt === 0 || now - lastCidFetchAt >= 25_000) &&
            typeof targetWin?.fetch === "function"
          ) {
            const topSideHref = findTopGeminiSidebarHref();
            const resolvedConvUrl = (() => {
              if (/\/app\/[a-zA-Z0-9_-]{6,}/.test(curHref)) return curHref;
              if (topSideHref) {
                return topSideHref.startsWith("http")
                  ? topSideHref
                  : `https://gemini.google.com${topSideHref.startsWith("/") ? "" : "/"}${topSideHref}`;
              }
              if (netCid) {
                const slug = netCid.replace(/^c_/, "");
                if (slug.length >= 6) return `https://gemini.google.com/app/${encodeURIComponent(slug)}`;
              }
              return "";
            })();
            if (resolvedConvUrl) {
              cidFetchInFlight = true;
              cidFetchAttempts++;
              lastCidFetchAt = now;
              void targetWin
                .fetch(resolvedConvUrl, { method: "GET", credentials: "include" })
                .then((r) => (r.ok ? r.text() : ""))
                .then((html) => {
                  if (settled || !html || html.length < 400) return;
                  const norm = html
                    .replace(/\\u003c/gi, "<")
                    .replace(/\\u003e/gi, ">")
                    .replace(/\\u0026/gi, "&")
                    .replace(/\\"/g, '"')
                    .replace(/\\n/g, "\n");
                  // Walk backwards through occurrences of delimiterNonce so we inspect the model's
                  // real closing reply first and NEVER match the user prompt's example XML tags!
                  const isPromptBoilerplate = (payload: string): boolean => {
                    const p = payload.trim();
                    return (
                      p.length === 0 ||
                      /^(?:\.{2,}|\[Nội dung|\[TASK|\[SYSTEM|\[REQUESTED CONTEXT\])/i.test(p) ||
                      /You are OrbitAgents|MANDATORY LANGUAGE|file_write path="\.\.\."|\[SYSTEM EXECUTION CONTRACT/i.test(p)
                    );
                  };
                  let searchFrom = norm.length;
                  let checked = 0;
                  while (searchFrom > 0 && checked < 6) {
                    const idx = norm.lastIndexOf(opts.delimiterNonce, searchFrom - 1);
                    if (idx === -1) break;
                    checked++;
                    searchFrom = idx;
                    const snippet = norm.slice(Math.max(0, idx - 2500), Math.min(norm.length, idx + 150_000));
                    const strictRec = parseWorkerResponse(snippet, opts.jobId, opts.delimiterNonce, false);
                    if (strictRec.kind === "incomplete") continue;
                    const bodyToCheck =
                      strictRec.kind === "success"
                        ? strictRec.artifact
                        : strictRec.kind === "ops"
                          ? strictRec.opsXml
                          : strictRec.kind === "request"
                            ? strictRec.requestXml
                            : strictRec.detail;
                    if (isPromptBoilerplate(bodyToCheck)) continue;
                    finish({ kind: "parsed", result: strictRec });
                    return;
                  }
                })
                .catch(() => {})
                .finally(() => {
                  cidFetchInFlight = false;
                });
            }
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
        // v3.9.0 Dead GraphQL Socket Fast-Fail:
        // When Gemini 4 `executeGraphqlStream` stops sending even 17B/30s keepalives (0 new bytes,
        // 0 answer chars, 0 thinking chars, static "Thinking…" placeholder), fail over cleanly at
        // 150s (Low/Medium) or 260s (High/Ultra) instead of hanging 720s (12 minutes)!
        const deadGqlSocketLimitMs = opts.isUltraDeepThinking ? 260_000 : 150_000;
        const deadGraphqlSocket =
          genActive &&
          genEndpoint === "executeGraphqlStream" &&
          genLastByteAt > 0 &&
          lastObservedText.length === 0 &&
          netText.length === 0 &&
          netThinkingChars === 0 &&
          lastDomThinkingSig.length <= 12 &&
          now - genLastByteAt >= deadGqlSocketLimitMs &&
          now - startedAt >= deadGqlSocketLimitMs;
        // v3.9.0 Classic Angular Stalled-Submit Fast-Fail:
        // On Classic Angular Gemini 4, prompt submit fires async `batchexecute:PCck7e` (~700ms) and
        // responses arrive over persistent `processSession` 10-45s later. Give fast/low models 55s
        // (and deep-thinking Neon/High models 85s) before failing over on bare `/app` with mr=0,
        // so live thinking turns are NEVER cut off while dead submits fail over faster than 12m.
        const angularQuietLimitMs = opts.isDeepThinking ? 75_000 : 50_000;
        const angularElapsedLimitMs = opts.isDeepThinking ? 85_000 : 55_000;
        const classicAngularDroppedSubmit =
          opts.netTap !== undefined &&
          hasGenuineStopButton &&
          !isLiveGeminiConvUrl &&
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
        // v3.9.0 Dead Zero-Network Stream Fast-Fail:
        // If NetTap is active and Stop button is mounted, yet NO network stream is open or finished
        // (`!netActive && !netDone && netText.length === 0 && netThinkingChars === 0`) and no new
        // substantive signal moved for >= 90s (even if routine processSession pings bumped netBytes),
        // fail over cleanly at 90s instead of hanging 12 minutes!
        const deadZeroNetStream =
          opts.netTap !== undefined &&
          hasGenuineStopButton &&
          !netActive &&
          !netDone &&
          netText.length === 0 &&
          netThinkingChars === 0 &&
          lastObservedText.length === 0 &&
          now - lastSubstantiveSignalAt >= 90_000 &&
          now - startedAt >= 90_000;
        const zeroRespFrozen =
          deadGraphqlSocket ||
          classicAngularDroppedSubmit ||
          deadZeroNetStream ||
          (lastObservedText.length === 0 &&
            ((now - lastSubstantiveSignalAt >= zeroQuietLimitMs &&
              now - lastAnyDomMutationAt >= domQuietFloorMs &&
              now - startedAt >= zeroQuietLimitMs) ||
              (now - lastSubstantiveSignalAt >= hardSigQuietLimitMs &&
                now - startedAt >= hardSigQuietLimitMs) ||
              now - startedAt >= zeroTotalLimitMs));
        // v3.8.0: Once non-empty response text has started arriving, measure stagnation strictly by
        // `lastTextChangeAt` (never spinner DOM mutations inside `<main>`) so a finished response
        // whose Stop button stays stuck cannot freeze for 15 minutes — while still granting 240s
        // when Stop button is mounted (and resolving cleanly via relaxed parse first!).
        const nonEmptyFrozenLimitMs = hasGenuineStopButton ? 240_000 : 90_000;
        const nonEmptyFrozen =
          lastObservedText.length > 0 && now - lastTextChangeAt >= nonEmptyFrozenLimitMs;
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

      // Stream just transitioned true -> false: nudge hidden DOM to flush, read immediately & resolve in 0ms!
      if (wasStreaming) {
        wasStreaming = false;
        streamEndedAt = now;
        dirty = false;
        lastExtractAt = now;
        nudgeHiddenTabRender();
        const endText = adapter.getLatestResponseText(opts.delimiterNonce);
        if (opts.ignoreText === undefined || endText !== opts.ignoreText) {
          // Monotonic watermark: never regress non-empty text back to "" or a UI status chip ("Hoàn thành")!
          if (endText.trim().length > 0 && !isUiStatusChromeText(endText) && endText !== lastObservedText) {
            lastObservedText = endText;
            lastMutationAt = now;
            resetInactivityTimeout();
          }
          const instantStrict = parseWorkerResponse(
            lastObservedText,
            opts.jobId,
            opts.delimiterNonce,
            false
          );
          if (instantStrict.kind !== "incomplete") {
            finish({ kind: "parsed", result: instantStrict });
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
        // Monotonic watermark: accept non-empty non-status updates; never erase captured text with "" or "Hoàn thành"!
        if (currentText.trim().length > 0 && !isUiStatusChromeText(currentText) && currentText !== lastObservedText) {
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

      // Fast-Path Strict Completion: if valid closed tags already match exact job_id & nonce, resolve after just 250ms!
      if (quietElapsed >= fastSettleMs) {
        const strictParsed = parseWorkerResponse(
          lastObservedText,
          opts.jobId,
          opts.delimiterNonce,
          false
        );
        if (strictParsed.kind !== "incomplete") {
          finish({ kind: "parsed", result: strictParsed });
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
          finish({ kind: "parsed", result: relaxedParsed });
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
        quietElapsed >= 4_000 &&
        (hasEverStreamed || quietElapsed >= 6_000)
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
        quietElapsed >= debounceMs + effectiveGraceMs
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
          const gqlDiagTag =
            lastObservedText.length === 0 && gqlDiagRaw
              ? gqlDiagRaw.includes("gql_wire")
                ? `;gql=${gqlDiagRaw.slice(-220)}`
                : !netActive && !netDone
                  ? `;netDiag=${gqlDiagRaw.slice(-180)}`
                  : ""
              : "";
          const elSec = Math.round((Date.now() - startedAt) / 1000);
          const mainDiagTag =
            lastObservedText.length === 0 && elSec >= 20 && elSec <= 35
              ? `;dom=${(adapter.getMainDomDiag?.() ?? "").slice(0, 460)}`
              : "";
          const diag = `job_wait(${opts.jobId.slice(-6)}):el=${elSec}s;stream=${adapter.isStreaming()};wasStr=${wasStreaming};inLen=${inLen};respLen=${lastObservedText.length}${mrTag};${netTag}${gqlDiagTag}${mainDiagTag};${opts.getDiag?.() ?? ""}`;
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
