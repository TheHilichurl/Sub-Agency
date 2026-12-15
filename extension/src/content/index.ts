import { buildWorkerPrompt, computeSha256Hex } from "../shared/delimiter";
import {
  AlertReason,
  DispatchJobCommand,
  ExternalSelectorConfig,
  FollowupPromptCommand,
  JobResultKind,
} from "../shared/protocol";
import { waitForCompletion } from "./completionDetector";
import { detectQuotaFromDocument } from "./quotaDetector";
import {
  DEFAULT_EXTERNAL_SELECTORS,
  DefaultDomAdapter,
  WorkerDomAdapter,
  compileSelectorProfile,
} from "./domAdapter";
import {
  attachContextFiles,
  formatContextFilesForPrompt,
  injectAndSubmitPrompt,
} from "./injector";

export type ContentJobResponse =
  | {
      ok: true;
      artifact: string;
      summary: string;
      checksum_sha256: string;
      result_kind: JobResultKind;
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
  malformedGraceMs?: number;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

let activeSelectorConfig: ExternalSelectorConfig = DEFAULT_EXTERNAL_SELECTORS;
let lastVerifiedEffort: { baseKind: string; effort: string } | null = null;

async function loadPackagedSelectorsIfAvailable(): Promise<void> {
  if (typeof chrome === "undefined" || !chrome.runtime?.getURL) return;
  try {
    const url = chrome.runtime.getURL("selectors.json");
    const resp = await fetch(url);
    if (resp.ok) {
      const cfg = (await resp.json()) as ExternalSelectorConfig;
      if (cfg && Array.isArray(cfg.inputSelectors)) {
        activeSelectorConfig = cfg;
      }
    }
  } catch {
    // keep default selectors
  }
}

export async function executeWorkerJob(
  cmd: DispatchJobCommand,
  opts: ExecuteJobOptions = {}
): Promise<ContentJobResponse> {
  const win = opts.win ?? (globalThis as unknown as Window & typeof globalThis);
  const adapter =
    opts.adapter ??
    new DefaultDomAdapter(win.document, compileSelectorProfile(activeSelectorConfig));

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
    if (cmd.gemini_mode === "chat" || cmd.gemini_mode === "task") {
      await adapter.selectSessionMode?.(cmd.gemini_mode);
    }
    if (cmd.selected_model && cmd.selected_model.toLowerCase() !== "auto") {
      await adapter.selectModel(cmd.selected_model);
    }
    attachContextFiles(adapter, cmd.context_payloads ?? [], win);
    const contextBlock = formatContextFilesForPrompt(cmd.context_payloads ?? []);
    const fullInstruction = contextBlock
      ? `${contextBlock}${cmd.instruction_text ?? ""}`
      : cmd.instruction_text ?? "";
    const wrappedPrompt = buildWorkerPrompt(
      cmd.job_id,
      cmd.delimiter_nonce,
      fullInstruction,
      {
        crudEnabled: cmd.crud_enabled,
        writeFiles: cmd.write_files,
        isOrchestrator: cmd.is_orchestrator,
        availableSubWorkers: cmd.available_sub_workers,
      }
    );
    await injectAndSubmitPrompt(adapter, wrappedPrompt, win);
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
    malformedGraceMs: opts.malformedGraceMs,
    timeoutMs: opts.timeoutMs,
    pollIntervalMs: opts.pollIntervalMs,
    autoApproveTask: cmd.gemini_mode === "task",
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

  if (outcome.kind === "malformed") {
    return {
      ok: false,
      error_code: "FORMAT_ERROR",
      detail: outcome.detail,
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

  if (outcome.result.kind === "request") {
    const checksum = await computeSha256Hex(outcome.result.requestXml);
    return {
      ok: true,
      artifact: outcome.result.requestXml,
      summary: "",
      checksum_sha256: checksum,
      result_kind: "request",
    };
  }

  if (outcome.result.kind === "ops") {
    const checksum = await computeSha256Hex(outcome.result.opsXml);
    return {
      ok: true,
      artifact: outcome.result.opsXml,
      summary: outcome.result.summary,
      checksum_sha256: checksum,
      result_kind: "ops",
    };
  }

  const checksum = await computeSha256Hex(outcome.result.artifact);
  return {
    ok: true,
    artifact: outcome.result.artifact,
    summary: outcome.result.summary,
    checksum_sha256: checksum,
    result_kind: "artifact",
  };
}

export async function executeFollowupTurn(
  cmd: FollowupPromptCommand,
  opts: ExecuteJobOptions = {}
): Promise<ContentJobResponse> {
  const win = opts.win ?? (globalThis as unknown as Window & typeof globalThis);
  const adapter =
    opts.adapter ??
    new DefaultDomAdapter(win.document, compileSelectorProfile(activeSelectorConfig));

  const preAlert = adapter.detectAlertCondition();
  if (preAlert) {
    return {
      ok: false,
      error_code: preAlert.reason,
      detail: preAlert.detail,
      alert_reason: preAlert.reason,
    };
  }

  const previousText = adapter.getLatestResponseText();
  try {
    await injectAndSubmitPrompt(adapter, cmd.prompt_text, win);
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
    malformedGraceMs: opts.malformedGraceMs,
    timeoutMs: opts.timeoutMs,
    pollIntervalMs: opts.pollIntervalMs,
    ignoreText: previousText,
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
  if (outcome.kind === "malformed") {
    return {
      ok: false,
      error_code: "FORMAT_ERROR",
      detail: outcome.detail,
    };
  }
  if (outcome.kind === "timeout") {
    return {
      ok: false,
      error_code: "JOB_TIMEOUT",
      detail: `Timed out waiting for follow-up turn ${cmd.turn_index} of job ${cmd.job_id}`,
    };
  }
  if (outcome.result.kind === "error") {
    return {
      ok: false,
      error_code: outcome.result.code,
      detail: outcome.result.detail,
    };
  }
  if (outcome.result.kind === "request") {
    const checksum = await computeSha256Hex(outcome.result.requestXml);
    return {
      ok: true,
      artifact: outcome.result.requestXml,
      summary: "",
      checksum_sha256: checksum,
      result_kind: "request",
    };
  }
  if (outcome.result.kind === "ops") {
    const checksum = await computeSha256Hex(outcome.result.opsXml);
    return {
      ok: true,
      artifact: outcome.result.opsXml,
      summary: outcome.result.summary,
      checksum_sha256: checksum,
      result_kind: "ops",
    };
  }
  const checksum = await computeSha256Hex(outcome.result.artifact);
  return {
    ok: true,
    artifact: outcome.result.artifact,
    summary: outcome.result.summary,
    checksum_sha256: checksum,
    result_kind: "artifact",
  };
}

if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  void loadPackagedSelectorsIfAvailable();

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

    if (message?.type === "GET_QUOTA_METRICS") {
      const quota = detectQuotaFromDocument(document, activeSelectorConfig);
      if (quota.active_model) {
        const lowerModel = quota.active_model.toLowerCase();
        if (lowerModel.includes("neon")) {
          if (
            lastVerifiedEffort &&
            lastVerifiedEffort.baseKind === "neon" &&
            !/(low|medium|high)/i.test(lowerModel)
          ) {
            quota.active_model = `${quota.active_model} (${lastVerifiedEffort.effort})`;
          }
        } else {
          lastVerifiedEffort = null;
        }
      }
      sendResponse({ quota });
      return false;
    }

    if (message?.type === "UPDATE_SELECTORS" && message.selectors) {
      activeSelectorConfig = message.selectors as ExternalSelectorConfig;
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type === "CHECK_DOM_HEALTH") {
      const adapter = new DefaultDomAdapter(
        document,
        compileSelectorProfile(activeSelectorConfig)
      );
      sendResponse(adapter.checkDomHealth());
      return false;
    }

    if (message?.type === "RECYCLE_NEW_CHAT") {
      const adapter = new DefaultDomAdapter(
        document,
        compileSelectorProfile(activeSelectorConfig)
      );
      const clicked = adapter.clickNewChat();
      sendResponse({ ok: clicked });
      return false;
    }

    if (message?.type === "SET_MODEL" && typeof message.model === "string") {
      const adapter = new DefaultDomAdapter(
        document,
        compileSelectorProfile(activeSelectorConfig)
      );
      const targetMode =
        message.gemini_mode === "task" || message.gemini_mode === "chat"
          ? (message.gemini_mode as "chat" | "task")
          : null;
      void (async () => {
        if (targetMode) {
          await adapter.selectSessionMode(targetMode);
        }
        const res = await adapter.selectModelDetailed(message.model);
        if (res.verified_effort) {
          lastVerifiedEffort = { baseKind: "neon", effort: res.verified_effort };
        } else if (!message.model.toLowerCase().includes("neon")) {
          lastVerifiedEffort = null;
        }
        sendResponse(res);
      })();
      return true;
    }

    if (message?.type === "EXECUTE_JOB") {
      void executeWorkerJob(message.payload as DispatchJobCommand).then((res) => {
        sendResponse(res);
      });
      return true;
    }

    if (message?.type === "EXECUTE_FOLLOWUP") {
      void executeFollowupTurn(message.payload as FollowupPromptCommand).then((res) => {
        sendResponse(res);
      });
      return true;
    }

    return false;
  });
}
