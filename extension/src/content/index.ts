import { buildWorkerPrompt, computeSha256Hex } from "../shared/delimiter";
import { AlertReason, DispatchJobCommand } from "../shared/protocol";
import { waitForCompletion } from "./completionDetector";
import { DefaultDomAdapter, WorkerDomAdapter } from "./domAdapter";
import { attachContextFiles, injectAndSubmitPrompt } from "./injector";

export type ContentJobResponse =
  | {
      ok: true;
      artifact: string;
      summary: string;
      checksum_sha256: string;
    }
  | {
      ok: false;
      error_code: string;
      detail: string;
      alert_reason?: AlertReason;
    };

export interface ExecuteJobOptions {
  adapter?: WorkerDomAdapter;
  win?: Window & typeof globalThis;
  debounceMs?: number;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export async function executeWorkerJob(
  cmd: DispatchJobCommand,
  opts: ExecuteJobOptions = {}
): Promise<ContentJobResponse> {
  const win = opts.win ?? (globalThis as unknown as Window & typeof globalThis);
  const adapter = opts.adapter ?? new DefaultDomAdapter(win.document);

  const preAlert = adapter.detectAlertCondition();
  if (preAlert) {
    return {
      ok: false,
      error_code: preAlert.reason,
      detail: preAlert.detail,
      alert_reason: preAlert.reason,
    };
  }

  try {
    attachContextFiles(adapter, cmd.context_payloads ?? [], win);
    const wrappedPrompt = buildWorkerPrompt(
      cmd.job_id,
      cmd.delimiter_nonce,
      cmd.instruction_text ?? ""
    );
    injectAndSubmitPrompt(adapter, wrappedPrompt, win);
  } catch (err) {
    return {
      ok: false,
      error_code: "DOM_ERROR",
      detail: err instanceof Error ? err.message : String(err),
      alert_reason: "DOM_ERROR",
    };
  }

  const outcome = await waitForCompletion(adapter, {
    jobId: cmd.job_id,
    delimiterNonce: cmd.delimiter_nonce,
    debounceMs: opts.debounceMs,
    timeoutMs: opts.timeoutMs,
    pollIntervalMs: opts.pollIntervalMs,
    MutationObserverCtor: win.MutationObserver,
  });

  if (outcome.kind === "alert") {
    return {
      ok: false,
      error_code: outcome.alert.reason,
      detail: outcome.alert.detail,
      alert_reason: outcome.alert.reason,
    };
  }

  if (outcome.kind === "timeout") {
    return {
      ok: false,
      error_code: "JOB_TIMEOUT",
      detail: `Timed out waiting for completion of job ${cmd.job_id}`,
    };
  }

  if (outcome.result.kind === "error") {
    return {
      ok: false,
      error_code: outcome.result.code,
      detail: outcome.result.detail,
    };
  }

  const checksum = await computeSha256Hex(outcome.result.artifact);
  return {
    ok: true,
    artifact: outcome.result.artifact,
    summary: outcome.result.summary,
    checksum_sha256: checksum,
  };
}

if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "GET_HEAP_METRICS") {
      const perf = performance as Performance & {
        memory?: { usedJSHeapSize: number };
      };
      const heapMb = perf.memory
        ? Math.round((perf.memory.usedJSHeapSize / (1024 * 1024)) * 100) / 100
        : null;
      sendResponse({ heap_mb: heapMb });
      return false;
    }

    if (message?.type === "RECYCLE_NEW_CHAT") {
      const adapter = new DefaultDomAdapter(document);
      const clicked = adapter.clickNewChat();
      sendResponse({ ok: clicked });
      return false;
    }

    if (message?.type === "EXECUTE_JOB") {
      void executeWorkerJob(message.payload as DispatchJobCommand).then((res) => {
        sendResponse(res);
      });
      return true; // keep async message channel open
    }

    return false;
  });
}
