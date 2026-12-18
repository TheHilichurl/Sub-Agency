import {
  ParsedWorkerResponse,
  parseWorkerResponse,
  sanitizeLiveStreamPreview,
} from "../shared/delimiter";
import { AlertCondition, WorkerDomAdapter } from "./domAdapter";
import type { NetTapEvent } from "./netTap";

const GENERIC_REFUSAL_RE =
  /(tôi (?:chỉ )?là một mô hình ngôn ngữ|tôi không được lập trình để làm điều đó|nằm ngoài (?:khả năng|mục đích)|chỉ có thể tạo văn bản|công nghệ trí tuệ nhân tạo dựa trên văn bản|không thể trợ giúp về điều đó|i(?:'m| am) (?:just )?a (?:large )?language model|i'm having a hard time fulfilling your request|can i help you with something else instead|seem to be encountering an error|try something else for you|i(?:'m| am) not programmed to do that|as an ai(?: language model)?, i cannot|outside the purpose for which i was created)/i;

const GEMINI_TRANSIENT_ERROR_RE =
  /(i encountered an error doing what you asked|something went wrong\.?\s*(?:please )?try again|an error occurred\.?\s*(?:please )?try again|couldn't (?:process|generate|complete) (?:your |the )?(?:request|response|file)|đã xảy ra lỗi(?:\s+khi xử lý|\.|,)?|không thể xử lý yêu cầu|vui lòng thử lại sau)/i;

export interface NetTapHandle {
  getLatest: () => NetTapEvent | null;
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
  let latest: NetTapEvent | null = null;
  const listeners = new Set<(ev: NetTapEvent) => void>();

  const onMsg = (ev: MessageEvent) => {
    const data = ev?.data as Partial<NetTapEvent> | null;
    if (!data || data.__orbitNetTap !== true) return;
    if (typeof data.startedAt === "number" && data.startedAt < minStartedAt) return;
    const typed = data as NetTapEvent;
    latest = typed;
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
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 60;
  const ObserverCtor = opts.MutationObserverCtor ?? globalThis.MutationObserver;

  const startedAt = Date.now();
  let lastMutationAt = startedAt;
  let lastTextChangeAt = startedAt;
  let lastAnyDomMutationAt = startedAt;
  let lastObservedText = adapter.getLatestResponseText(opts.delimiterNonce);
  let dirty = true;
  let lastExtractAt = 0;
  let wasStreaming = false;
  let hasEverStreamed = false;
  let streamEndedAt = 0;
  let retriedUnsent = false;
  let silentDropRetried = false;
  let silentDropRetryAt = 0;
  let tickCount = 0;
  const silentDropMs = opts.silentDropDetectMs ?? 15_000;
  const silentDropPostRetryMs = Math.min(18_000, Math.max(silentDropMs, 200));

  // Dual-Channel Zero-Render Network Stream Tap state (from MV3 MAIN-world netTap.ts)
  const targetWin = opts.win ?? (typeof window !== "undefined" ? window : undefined);
  let netReqId: number | null = null;
  let netActive = false;
  let netDone = false;
  let netText = "";
  let netThinkingChars = 0;
  let netThinkingText = "";
  let thinkingStartedAt = 0;
  let thinkingEndedAt = 0;
  let netBytes = 0;
  let netEndpoint = "";
  let netLastEventAt = 0;
  let lastStreamEmitAt = 0;
  let lastStreamEmitSig = "";
  let lastRenderNudgeAt = startedAt;

  const extractDomThinkingText = (): string => {
    try {
      const doc = adapter.getResponseContainer()?.ownerDocument;
      if (!doc) return "";
      const nodes = doc.querySelectorAll(
        'model-thoughts, .thought-content, [data-test-id="thought-content"], .thoughts-content, .ds-think-content, [class*="thinking-content" i]'
      );
      if (!nodes || nodes.length === 0) return "";
      const last = nodes[nodes.length - 1] as HTMLElement;
      const txt = (last?.innerText || last?.textContent || "").trim();
      return txt.slice(0, 1200);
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
    } catch {
      // ignore synthetic layout read errors
    }
  };

  const emitLiveStreamPreview = (rawCandidate: string, thinkingChars: number) => {
    if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) return;
    const now = Date.now();
    if (lastStreamEmitAt > 0 && now - lastStreamEmitAt < 80) return;

    const preview = sanitizeLiveStreamPreview(rawCandidate);
    const thoughtText = (netThinkingText || extractDomThinkingText()).slice(0, 1200);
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
    try {
      void chrome.runtime.sendMessage({
        type: "STREAM_PROGRESS",
        job_id: opts.jobId,
        text_preview: preview.slice(0, 60000),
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
    // Always observe documentElement when available so React/Angular replacing <main>/<chat-window>
    // on /app -> /app/<id> navigation NEVER detaches our MutationObserver!
    const observeRoot = container.ownerDocument?.documentElement ?? container;
    // Ultra-lightweight observer: NEVER walk DOM inside MutationObserver callback (prevents Chrome Page Unresponsive!)
    const observer = new ObserverCtor(() => {
      dirty = true;
      lastAnyDomMutationAt = Date.now();
    });

    const resetInactivityTimeout = () => {
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      timeoutTimer = setTimeout(() => {
        finish({ kind: "timeout" });
      }, timeoutMs);
    };

    const tryResolveFromNetTap = (isFinal: boolean): boolean => {
      const trimmed = netText.trim();
      if (!trimmed) return false;
      if (opts.ignoreText !== undefined && trimmed === opts.ignoreText.trim()) return false;

      // 1. Zero-render instant strict match (resolves in 0ms without waiting for DOM layout!)
      const strict = parseWorkerResponse(trimmed, opts.jobId, opts.delimiterNonce, false);
      if (strict.kind !== "incomplete") {
        finish({ kind: "parsed", result: strict });
        return true;
      }

      if (!isFinal) return false;

      // 2. StreamGenerate HTTP EOF reached: reject transient server errors & refusals immediately!
      if (trimmed.length < 260 && GEMINI_TRANSIENT_ERROR_RE.test(trimmed)) {
        finish({
          kind: "alert",
          alert: {
            reason: "DOM_ERROR",
            detail: `Gemini returned transient server error (auto-retry): "${trimmed.slice(0, 120)}"`,
          },
        });
        return true;
      }
      if (trimmed.length < 260 && GENERIC_REFUSAL_RE.test(trimmed)) {
        finish({
          kind: "malformed",
          detail: "Model emitted generic refusal without XML protocol tags (caught via Zero-Render Stream Tap)",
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
        if (rescued.length > 0 && !(rescued.length < 260 && GENERIC_REFUSAL_RE.test(rescued))) {
          finish({
            kind: "parsed",
            result: { kind: "success", artifact: rescued, summary: "" },
          });
          return true;
        }
      }
      return false;
    };

    const handleNetTapEvent = (data: Partial<NetTapEvent>) => {
      if (settled) return;
      if (typeof data.startedAt === "number" && data.startedAt < startedAt - 5_000) {
        return; // Ignore older turn's stream
      }
      // v1.1.2: Ignore background Gemini `batchexecute` RPCs (sidebar/quota/telemetry) that carry
      // 0 candidate text and 0 thinking chars — they must NEVER mark `hasEverStreamed` or `streamEndedAt`!
      const isEmptyBatchRpc =
        data.endpoint === "batchexecute" &&
        !(typeof data.text === "string" && data.text.length > 0) &&
        !(typeof data.thinkingChars === "number" && data.thinkingChars > 0);
      if (isEmptyBatchRpc) {
        return;
      }
      if (netReqId !== null && data.reqId !== netReqId && data.kind !== "start") {
        // Accept newer stream if a retry fired
        if (typeof data.reqId === "number" && data.reqId < netReqId) return;
      }

      const now = Date.now();
      netReqId = typeof data.reqId === "number" ? data.reqId : netReqId;
      netLastEventAt = now;
      lastAnyDomMutationAt = now;
      resetInactivityTimeout();

      if (typeof data.thinkingChars === "number" && data.thinkingChars > netThinkingChars) {
        netThinkingChars = data.thinkingChars;
        if (thinkingStartedAt === 0) thinkingStartedAt = startedAt;
      }
      if (typeof data.thinkingText === "string" && data.thinkingText.length > netThinkingText.length) {
        netThinkingText = data.thinkingText;
        if (thinkingStartedAt === 0) thinkingStartedAt = startedAt;
      }
      if (typeof data.bytes === "number" && data.bytes > netBytes) {
        netBytes = data.bytes;
      }
      if (typeof data.endpoint === "string" && data.endpoint.length > 0) {
        netEndpoint = data.endpoint;
      }
      if (typeof data.text === "string" && data.text.length > 0) {
        if (data.text !== netText) {
          netText = data.text;
          lastMutationAt = now;
          lastTextChangeAt = now;
        }
      }

      if (data.kind === "start" || data.kind === "chunk") {
        netActive = true;
        // Only mark hasEverStreamed once real candidate text or thinking chars arrive!
        if (netText.length > 0 || netThinkingChars > 0) {
          hasEverStreamed = true;
        }
        if (!tryResolveFromNetTap(false)) {
          emitLiveStreamPreview(netText, netThinkingChars);
        }
      } else if (data.kind === "done") {
        netActive = false;
        if (netText.length > 0 || netThinkingChars > 0) {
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
        netActive = false;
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

    // Replay any NetTap event that arrived during injectAndSubmitPrompt's post-click settle!
    const preBuffered = opts.netTap?.getLatest();
    if (preBuffered) {
      handleNetTapEvent(preBuffered);
      if (settled) return;
    }

    const evaluate = () => {
      if (settled) return;
      if (opts.abortSignal?.aborted) {
        finish({ kind: "timeout" });
        return;
      }
      tickCount++;

      // Check alert banners on first tick and every 4th tick (~600ms) to avoid DOM thrashing
      if (tickCount === 1 || tickCount % 4 === 0) {
        const alert = adapter.detectAlertCondition();
        if (alert) {
          finish({ kind: "alert", alert });
          return;
        }
      }

      // Auto-dismiss Gemini onboarding ("Hand off tasks to Gemini") & Connected Apps permission dialogs
      if (tickCount === 1 || tickCount % 10 === 0) {
        adapter.tryDismissOnboardingOrConsentDialog?.();
      }
      if (opts.autoApproveTask && adapter.tryAutoApproveTaskPrompt) {
        adapter.tryAutoApproveTaskPrompt();
      }

      const streaming = adapter.isStreaming();
      const now = Date.now();

      // Self-healing guard: if after 8s we never saw streaming and prompt text is still stuck inside
      // the composer input (even if an old response exists on the page), retry submit once at 8s & fail fast at 22s!
      if (!streaming && !hasEverStreamed && !netActive && !netDone && now - startedAt >= 8_000) {
        const inputEl = adapter.getInputElement();
        const stuckLen = inputEl
          ? (
              (inputEl as HTMLTextAreaElement).value ??
              inputEl.textContent ??
              ""
            ).trim().length
          : 0;
        if (stuckLen > 20 && !retriedUnsent && opts.onRetryUnsent) {
          retriedUnsent = true;
          try {
            opts.onRetryUnsent();
          } catch {
            // ignore
          }
        } else if (stuckLen > 20 && now - startedAt >= 22_000) {
          finish({
            kind: "alert",
            alert: {
              reason: "DOM_ERROR",
              detail: `Prompt remained unsent in composer (${stuckLen} chars) after retry; ${opts.getDiag?.() ?? ""}`,
            },
          });
          return;
        }
      }

      // While Gemini is actively streaming, extract on DOM mutation (>=200ms) OR unconditionally every 900ms
      // so respLen NEVER stays stuck at 0 even if React swapped an inner container!
      if (streaming) {
        wasStreaming = true;
        hasEverStreamed = true;
        streamEndedAt = 0;
        if (netDone && tryResolveFromNetTap(true)) return;
        const hadDomMutation = dirty;
        if ((dirty && now - lastExtractAt >= 200) || now - lastExtractAt >= 900) {
          dirty = false;
          lastExtractAt = now;
          const streamingText = adapter.getLatestResponseText(opts.delimiterNonce);
          const isOldTurn = opts.ignoreText !== undefined && streamingText === opts.ignoreText;
          if (!isOldTurn && streamingText !== lastObservedText) {
            lastObservedText = streamingText;
            lastMutationAt = now;
            lastTextChangeAt = now;
            resetInactivityTimeout();
            emitLiveStreamPreview(lastObservedText, netThinkingChars);
          } else if (hadDomMutation && !isOldTurn && lastObservedText.length > 0) {
            // Live DOM mutations occurring inside response container while streaming: keep inactivity alive,
            // but DO NOT reset lastTextChangeAt so a spinning cursor/button never freezes a finished response!
            lastMutationAt = now;
            resetInactivityTimeout();
          }
        }
        // Fast-path: if exact strict closing tags matching job_id & nonce are already fully rendered
        // and text has been quiet for 150ms (tool requests) or 250ms (final output), resolve immediately!
        const isOldObserved = opts.ignoreText !== undefined && lastObservedText === opts.ignoreText;
        const fastThreshold = lastObservedText.includes("</blindbox_request>") ? 150 : 250;
        if (!isOldObserved && lastObservedText.length > 0 && now - lastTextChangeAt >= fastThreshold) {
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
        // Fast Large-Response Rescue: if Gemini already rendered >= 200 chars and text stopped changing
        // for 10s while isStreaming() stays stuck true (e.g. lingering/false-positive mdc-button),
        // try relaxed parse at 10s and clean-unwrap rescue at 16s instead of hanging!
        if (!isOldObserved && lastObservedText.length >= 200 && now - lastTextChangeAt >= 10_000) {
          const relaxedStuck = parseWorkerResponse(
            lastObservedText,
            opts.jobId,
            opts.delimiterNonce,
            true
          );
          if (relaxedStuck.kind !== "incomplete") {
            finish({ kind: "parsed", result: relaxedStuck });
            return;
          }
          if (
            opts.malformedGraceMs === undefined &&
            now - lastTextChangeAt >= 16_000 &&
            !/<blindbox_(?:ops|request)\b/i.test(lastObservedText)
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
        // Thinking-Aware Anti-Hang guard:
        // - If respLen === 0 (e.g. 4 Neon High server-side thinking with collapsed thoughts drawer),
        //   allow 120s even with 0 DOM mutations, or up to 240s while DOM mutations are actively streaming!
        // - If respLen > 0 and frozen for 90s, try relaxed parse or rescue before raising DOM_ERROR.
        const zeroRespFrozen =
          lastObservedText.length === 0 &&
          ((now - lastAnyDomMutationAt >= 120_000 && now - startedAt >= 120_000) ||
            now - startedAt >= 240_000);
        const nonEmptyFrozen = lastObservedText.length > 0 && now - lastMutationAt >= 90_000;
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
          finish({
            kind: "alert",
            alert: {
              reason: "DOM_ERROR",
              detail: `Stream stalled (respLen=${lastObservedText.length}, domQuiet=${Math.round((now - lastAnyDomMutationAt) / 1000)}s); ${opts.getDiag?.() ?? ""}`,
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
          // Monotonic watermark: never regress non-empty text back to "" when virtualizer swaps nodes!
          if (endText.trim().length > 0 && endText !== lastObservedText) {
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
          (opts.ignoreText !== undefined && lastObservedText === opts.ignoreText);
        if (noNewOutputYet) {
          const inpNow = adapter.getInputElement();
          const curInLen = inpNow
            ? ((inpNow as HTMLTextAreaElement).value ?? inpNow.textContent ?? "").trim().length
            : 0;
          if (curInLen === 0) {
            if (!silentDropRetried && opts.onSilentDropRetry) {
              silentDropRetried = true;
              silentDropRetryAt = now;
              try {
                void Promise.resolve(opts.onSilentDropRetry()).catch(() => {});
              } catch {
                // ignore
              }
              return;
            }
            if (!opts.onSilentDropRetry || now - silentDropRetryAt >= silentDropPostRetryMs) {
              const sec = Math.max(1, Math.round((now - startedAt) / 1000));
              finish({
                kind: "alert",
                alert: {
                  reason: "DOM_ERROR",
                  detail: `Silent submit drop: no network request or response after ${sec}s (retried=${silentDropRetried}); ${opts.getDiag?.() ?? ""}`,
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
        if (opts.ignoreText !== undefined && currentText === opts.ignoreText) {
          if (!wasStreaming && now - startedAt >= 90_000) {
            finish({
              kind: "alert",
              alert: {
                reason: "DOM_ERROR",
                detail: `Follow-up turn saw no new response after 90s (stuck on previous turn text); ${opts.getDiag?.() ?? ""}`,
              },
            });
          }
          return;
        }
        // Monotonic watermark: accept non-empty updates; never erase captured text with a transient ""!
        if (currentText.trim().length > 0 && currentText !== lastObservedText) {
          lastObservedText = currentText;
          lastMutationAt = now;
          resetInactivityTimeout();
          return;
        }
      }

      if (opts.ignoreText !== undefined && lastObservedText === opts.ignoreText) {
        if (!wasStreaming && now - startedAt >= 90_000) {
          finish({
            kind: "alert",
            alert: {
              reason: "DOM_ERROR",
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
        if ((hasEverStreamed && streamEndedAt > 0 && now - streamEndedAt >= 2000) || quietElapsed >= 3000) {
          const latestUnscoped = adapter.getLatestResponseText();
          if (
            latestUnscoped.trim().length > 0 &&
            (opts.ignoreText === undefined || latestUnscoped !== opts.ignoreText)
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
          /<(?:blindbox_|file_write|file_patch|read_file|grep_search|run_cmd|mcp_call|spawn_worker)\b/i.test(
            plainCandidate
          );
        const isTransientServerErr =
          plainCandidate.length < 260 && GEMINI_TRANSIENT_ERROR_RE.test(plainCandidate);
        if (isTransientServerErr && !isOld) {
          finish({
            kind: "alert",
            alert: {
              reason: "DOM_ERROR",
              detail: `Gemini returned transient server error (auto-retry): "${plainCandidate.slice(0, 120)}"`,
            },
          });
          return;
        }
        const isGenericRefusal =
          plainCandidate.length < 260 && GENERIC_REFUSAL_RE.test(plainCandidate);
        if (plainCandidate.length > 0 && !isOld && !hasPartialXml && !isGenericRefusal) {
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
          detail:
            "Worker finished streaming without valid blindbox_out/blindbox_ops/blindbox_request delimiter tags",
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
          const isRefusal =
            latestUnscoped.length < 260 && GENERIC_REFUSAL_RE.test(latestUnscoped);
          if (isRefusal) {
            finish({
              kind: "malformed",
              detail: "Model emitted generic refusal without XML protocol tags",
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
              reason: "DOM_ERROR",
              detail: `Stream was stopped before any output arrived (stopped-response banner); ${opts.getDiag?.() ?? ""}`,
            },
          });
          return;
        }
      }

      // Fail-fast if Gemini finished streaming but response extractor still saw 0 chars for 15s
      if (
        hasEverStreamed &&
        streamEndedAt > 0 &&
        lastObservedText.trim().length === 0 &&
        now - streamEndedAt >= 15_000
      ) {
        finish({
          kind: "alert",
          alert: {
            reason: "DOM_ERROR",
            detail: `Stream completed but extracted response text remained empty after 15s; ${opts.getDiag?.() ?? ""}`,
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
        finish({
          kind: "alert",
          alert: {
            reason: "DOM_ERROR",
            detail: `Dead submit — no stream or network activity after 35s (fast failover); ${opts.getDiag?.() ?? ""}`,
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
          const diag = `job_wait(${opts.jobId.slice(-6)}):el=${Math.round((Date.now() - startedAt) / 1000)}s;stream=${adapter.isStreaming()};wasStr=${wasStreaming};inLen=${inLen};respLen=${lastObservedText.length};${netTag};${opts.getDiag?.() ?? ""}`;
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

    evaluate();
  });
}
