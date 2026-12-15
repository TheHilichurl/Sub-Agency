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
  const debounceMs = opts.debounceMs ?? 1500;
  const malformedGraceMs = opts.malformedGraceMs ?? 6000;
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 50;
  const ObserverCtor = opts.MutationObserverCtor ?? globalThis.MutationObserver;

  let lastMutationAt = Date.now();
  let lastObservedText = adapter.getLatestResponseText();

  return await new Promise<CompletionOutcome>((resolve) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const container = adapter.getResponseContainer();
    const observer = new ObserverCtor(() => {
      const nextText = adapter.getLatestResponseText();
      if (nextText !== lastObservedText) {
        lastObservedText = nextText;
        lastMutationAt = Date.now();
      }
    });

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

      const alert = adapter.detectAlertCondition();
      if (alert) {
        finish({ kind: "alert", alert });
        return;
      }

      if (opts.autoApproveTask && adapter.tryAutoApproveTaskPrompt) {
        adapter.tryAutoApproveTaskPrompt();
      }

      const currentText = adapter.getLatestResponseText();
      if (opts.ignoreText !== undefined && currentText === opts.ignoreText) {
        return;
      }
      if (currentText !== lastObservedText) {
        lastObservedText = currentText;
        lastMutationAt = Date.now();
        return;
      }

      // Signal 1: streaming indicator / stop button must be absent
      if (adapter.isStreaming()) {
        return;
      }

      const quietElapsed = Date.now() - lastMutationAt;
      // Signal 2: no DOM/text mutation during debounceMs
      if (quietElapsed < debounceMs) {
        return;
      }

      // Signal 3: valid delimiter tags matching exact job_id & delimiter_nonce
      const parsed = parseWorkerResponse(
        currentText,
        opts.jobId,
        opts.delimiterNonce
      );
      if (parsed.kind !== "incomplete") {
        finish({ kind: "parsed", result: parsed });
        return;
      }

      // Fail-fast if stream settled with non-empty text but malformed/missing closing tags
      if (
        currentText.trim().length > 0 &&
        quietElapsed >= debounceMs + malformedGraceMs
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
    timeoutTimer = setTimeout(() => {
      finish({ kind: "timeout" });
    }, timeoutMs);

    evaluate();
  });
}
