import { ParsedWorkerResponse, parseWorkerResponse } from "../shared/delimiter";
import { AlertCondition, WorkerDomAdapter } from "./domAdapter";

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
  getDiag?: () => string;
  abortSignal?: { aborted: boolean };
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
  let lastAnyDomMutationAt = startedAt;
  let lastObservedText = adapter.getLatestResponseText(opts.delimiterNonce);
  let dirty = true;
  let lastExtractAt = 0;
  let wasStreaming = false;
  let hasEverStreamed = false;
  let streamEndedAt = 0;
  let retriedUnsent = false;
  let tickCount = 0;

  return await new Promise<CompletionOutcome>((resolve) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const container = adapter.getResponseContainer();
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

    const finish = (outcome: CompletionOutcome) => {
      if (settled) return;
      settled = true;
      observer.disconnect();
      if (pollTimer !== null) clearInterval(pollTimer);
      if (keepaliveTimer !== null) clearInterval(keepaliveTimer);
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      resolve(outcome);
    };

    observer.observe(container, {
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

      // Self-healing guard: if after 12s we never saw streaming and response is still empty while
      // prompt text is still stuck inside the composer input, retry submit automatically once!
      const noResponseYet =
        !streaming &&
        !wasStreaming &&
        (lastObservedText.trim().length === 0 ||
          (opts.ignoreText !== undefined && lastObservedText === opts.ignoreText));
      if (noResponseYet && now - startedAt >= 12_000) {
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
        } else if (stuckLen > 20 && now - startedAt >= 30_000) {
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

      // While Gemini is actively streaming, only walk DOM when MutationObserver saw a change (saves CPU & GC!)
      if (streaming) {
        wasStreaming = true;
        hasEverStreamed = true;
        streamEndedAt = 0;
        const hadDomMutation = dirty;
        if (dirty && now - lastExtractAt >= 200) {
          dirty = false;
          lastExtractAt = now;
          const streamingText = adapter.getLatestResponseText(opts.delimiterNonce);
          const isOldTurn = opts.ignoreText !== undefined && streamingText === opts.ignoreText;
          if (!isOldTurn && streamingText !== lastObservedText) {
            lastObservedText = streamingText;
            lastMutationAt = now;
            resetInactivityTimeout();
          } else if (hadDomMutation && !isOldTurn && lastObservedText.length > 0) {
            // Live DOM mutations occurring inside response container while streaming: keep alive!
            lastMutationAt = now;
            resetInactivityTimeout();
          }
        }
        // Fast-path: if exact strict closing tags matching job_id & nonce are already fully rendered
        // and quiet for 150ms (tool requests) or 250ms (final output), resolve immediately!
        const isOldObserved = opts.ignoreText !== undefined && lastObservedText === opts.ignoreText;
        const fastThreshold = lastObservedText.includes("</blindbox_request>") ? 150 : 250;
        if (!isOldObserved && lastObservedText.length > 0 && now - lastMutationAt >= fastThreshold) {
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
        // Fast Large-Response Rescue: if Gemini already rendered >= 400 chars and stopped mutating text
        // for 12s while isStreaming() stays stuck true (e.g. lingering stop button on a 90KB report),
        // try relaxed parse at 12s and clean-unwrap rescue at 18s instead of discarding 90KB at 90s!
        if (!isOldObserved && lastObservedText.length >= 400 && now - lastMutationAt >= 12_000) {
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
            now - lastMutationAt >= 18_000 &&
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

      // Stream just transitioned true -> false: read DOM immediately & resolve in 0ms if strict tags are closed!
      if (wasStreaming) {
        wasStreaming = false;
        streamEndedAt = now;
        dirty = false;
        lastExtractAt = now;
        const endText = adapter.getLatestResponseText(opts.delimiterNonce);
        if (opts.ignoreText === undefined || endText !== opts.ignoreText) {
          if (endText !== lastObservedText) {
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

      // Not streaming: read DOM when dirty or periodically until settled
      if (dirty || now - lastExtractAt >= 300) {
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
        if (currentText !== lastObservedText) {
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
        const isGenericRefusal =
          plainCandidate.length < 260 &&
          /(tôi (?:chỉ )?là một mô hình ngôn ngữ|nằm ngoài mục đích mà tôi được tạo ra|không thể trợ giúp về điều đó|i(?:'m| am) (?:just )?a (?:large )?language model|as an ai(?: language model)?, i cannot|outside the purpose for which i was created)/i.test(
            plainCandidate
          );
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
            latestUnscoped.length < 260 &&
            /(tôi (?:chỉ )?là một mô hình ngôn ngữ|nằm ngoài mục đích mà tôi được tạo ra|không thể trợ giúp về điều đó|i(?:'m| am) (?:just )?a (?:large )?language model|as an ai(?: language model)?, i cannot|outside the purpose for which i was created)/i.test(
              latestUnscoped
            );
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
          const diag = `job_wait(${opts.jobId.slice(-6)}):el=${Math.round((Date.now() - startedAt) / 1000)}s;stream=${adapter.isStreaming()};wasStr=${wasStreaming};inLen=${inLen};respLen=${lastObservedText.length};${opts.getDiag?.() ?? ""}`;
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
