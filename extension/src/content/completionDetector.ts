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
  const debounceMs = opts.debounceMs ?? 800;
  const malformedGraceMs = opts.malformedGraceMs ?? 18_000;
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 300;
  const ObserverCtor = opts.MutationObserverCtor ?? globalThis.MutationObserver;

  let lastMutationAt = Date.now();
  let lastObservedText = adapter.getLatestResponseText();
  let dirty = true;
  let lastExtractAt = 0;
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

      // Check alert banners on first tick and every 2nd tick (~600ms) to avoid DOM thrashing
      if (tickCount === 1 || tickCount % 2 === 0) {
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
      // While Gemini is actively streaming, throttle full DOM reads to once per 900ms
      if (streaming) {
        if (dirty && now - lastExtractAt >= 900) {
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

      // Not streaming: read DOM when dirty or periodically until settled
      if (dirty || now - lastExtractAt >= pollIntervalMs) {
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
      // Signal 2: no text mutation during debounceMs
      if (quietElapsed < debounceMs) {
        return;
      }

      // Signal 3: valid delimiter tags matching exact job_id & delimiter_nonce
      const parsed = parseWorkerResponse(
        lastObservedText,
        opts.jobId,
        opts.delimiterNonce
      );
      if (parsed.kind !== "incomplete") {
        finish({ kind: "parsed", result: parsed });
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
