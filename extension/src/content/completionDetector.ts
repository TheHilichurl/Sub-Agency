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
  const debounceMs = opts.debounceMs ?? 700;
  const fastSettleMs = Math.min(debounceMs, 250);
  const malformedGraceMs = opts.malformedGraceMs ?? 18_000;
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 150;
  const ObserverCtor = opts.MutationObserverCtor ?? globalThis.MutationObserver;

  let lastMutationAt = Date.now();
  let lastObservedText = adapter.getLatestResponseText();
  let dirty = true;
  let lastExtractAt = 0;
  let wasStreaming = false;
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
      tickCount++;

      // Check alert banners on first tick and every 4th tick (~600ms) to avoid DOM thrashing
      if (tickCount === 1 || tickCount % 4 === 0) {
        const alert = adapter.detectAlertCondition();
        if (alert) {
          finish({ kind: "alert", alert });
          return;
        }
      }

      if (opts.autoApproveTask && adapter.tryAutoApproveTaskPrompt) {
        adapter.tryAutoApproveTaskPrompt();
      }

      const streaming = adapter.isStreaming();
      const now = Date.now();

      // While Gemini is actively streaming, throttle full DOM reads to once per 800ms
      if (streaming) {
        wasStreaming = true;
        if (dirty && now - lastExtractAt >= 800) {
          dirty = false;
          lastExtractAt = now;
          const streamingText = adapter.getLatestResponseText();
          if (streamingText !== lastObservedText) {
            lastObservedText = streamingText;
            lastMutationAt = now;
            resetInactivityTimeout();
          }
        }
        return;
      }

      // Stream just transitioned true -> false: force immediate DOM read (0ms dead wait!)
      if (wasStreaming) {
        wasStreaming = false;
        dirty = true;
      }

      // Not streaming: read DOM when dirty or periodically until settled
      if (dirty || now - lastExtractAt >= 300) {
        dirty = false;
        lastExtractAt = now;
        const currentText = adapter.getLatestResponseText();
        if (opts.ignoreText !== undefined && currentText === opts.ignoreText) {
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

      // Relaxed Fallback after 1.5s quiet: accept valid closed tags matching job_id even if LLM omitted summary or drifted nonce
      if (quietElapsed >= Math.max(debounceMs, 1500)) {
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
      }

      // Fail-fast if stream settled with non-empty text but malformed/missing closing tags.
      // On weak networks, if an opening <blindbox_*> tag is already present, grant extra stall grace before failing.
      const hasOpenedBlindboxTag =
        /<blindbox_(?:out|ops|request|error)\b/i.test(lastObservedText);
      const effectiveGraceMs =
        hasOpenedBlindboxTag && opts.malformedGraceMs === undefined
          ? 45_000
          : malformedGraceMs;
      if (
        lastObservedText.trim().length > 0 &&
        quietElapsed >= debounceMs + effectiveGraceMs
      ) {
        finish({
          kind: "malformed",
          detail:
            "Worker finished streaming without valid blindbox_out/blindbox_ops/blindbox_request delimiter tags",
        });
      }
    };

    pollTimer = setInterval(evaluate, pollIntervalMs);
    // Keep MV3 Service Worker awake & emitting Native Messaging heartbeats during long Gemini streaming/thinking
    if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
      keepaliveTimer = setInterval(() => {
        try {
          void chrome.runtime.sendMessage({ type: "CONTENT_KEEPALIVE", job_id: opts.jobId });
        } catch {
          // ignore if runtime unavailable
        }
      }, 10_000);
    }
    resetInactivityTimeout();

    evaluate();
  });
}
