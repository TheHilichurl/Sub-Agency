import { buildWorkerPrompt, computeSha256Hex } from "../shared/delimiter";
import {
  AlertReason,
  DispatchJobCommand,
  ExternalSelectorConfig,
  FollowupPromptCommand,
  JobResultKind,
} from "../shared/protocol";
import { CompletionOutcome, createNetTapHandle, waitForCompletion } from "./completionDetector";
export { createNetTapHandle, waitForCompletion } from "./completionDetector";
export { hasBinaryMediaPayloads, injectAndSubmitPrompt } from "./injector";
import { detectQuotaFromDocument } from "./quotaDetector";
import { detectProviderFromUrl, parseModelEffort, resolveSemanticTier } from "../shared/provider";
import {
  DEFAULT_EXTERNAL_SELECTORS,
  DefaultDomAdapter,
  WorkerDomAdapter,
  compileSelectorProfile,
} from "./domAdapter";
import {
  attachContextFiles,
  attachTextAsFile,
  formatContextFilesForPrompt,
  injectAndSubmitPrompt,
  waitForUploadReady,
} from "./injector";

// v4.0.0 Prompt Delivery Thresholds:
// - Modern Gemini Quill & React/StyleX composers accept up to ~96 KB of direct pasted text cleanly via
//   ClipboardEvent("paste") with ZERO `push.clients6.google.com/upload/` or `ProcessFile` 267B hangs.
// - Keep `<!-- ORBIT_CONTEXT_FILE_SPLIT -->` stripped cleanly into a neat `---` separator for <96 KB,
//   and ONLY split out the heavy Data Payload as a `.txt` attachment when the prompt genuinely exceeds 96 KB.
const ORBIT_CONTEXT_FILE_SPLIT = "<!-- ORBIT_CONTEXT_FILE_SPLIT -->";
const HYBRID_DATA_ATTACH_THRESHOLD = 96_000;
const LARGE_DOM_PROMPT_THRESHOLD = 96_000;

function hasMountedTextAttachmentChip(
  adapter: WorkerDomAdapter,
  attachName: string
): boolean {
  try {
    const doc =
      adapter.getInputElement()?.ownerDocument ??
      adapter.getResponseContainer()?.ownerDocument;
    if (!doc) return false;
    const composerRoot =
      doc.querySelector("input-area-v2, .input-area-container, form") ?? doc;
    const chip = composerRoot.querySelector(
      'uploader-file-preview, [class*="file-preview" i], [class*="attachment" i], [data-test-id*="file" i], button[aria-label*="Remove" i], button[aria-label*="Xóa" i], [aria-label*=".txt" i]'
    );
    if (chip) return true;
    const txt = (composerRoot.textContent || "").toLowerCase();
    return txt.includes(attachName.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * v4.0.0 Hybrid File-In + Large-Payload Auto-Attachment:
 * Splits Control Prompt vs Heavy Data Payload when `ORBIT_CONTEXT_FILE_SPLIT` is present and data >= 14KB,
 * attaching ONLY the data payload as 1 `.txt` file with 15s timeout + DOM chip verification + safe paste fallback.
 */
async function submitPromptWithAutoAttach(
  adapter: WorkerDomAdapter,
  fullText: string,
  attachName: string,
  shortDirective: string,
  win: Window & typeof globalThis
): Promise<void> {
  const splitIdx = fullText.indexOf(ORBIT_CONTEXT_FILE_SPLIT);
  if (splitIdx >= 0) {
    const controlPart = fullText.slice(0, splitIdx).trim();
    const dataPart = fullText.slice(splitIdx + ORBIT_CONTEXT_FILE_SPLIT.length).trim();
    const mergedClean = `${controlPart}\n\n---\n${dataPart}`;
    if (dataPart.length >= HYBRID_DATA_ATTACH_THRESHOLD && controlPart.length >= 120) {
      const dataFileName = attachName.replace(/_prompt\.txt$/i, "_context.txt");
      const res = attachTextAsFile(adapter, dataFileName, dataPart, win);
      if (res.attached) {
        const ready = await waitForUploadReady(adapter, 1, 15_000);
        if (ready) {
          await new Promise((r) => setTimeout(r, 350));
          if (hasMountedTextAttachmentChip(adapter, dataFileName)) {
            const hybridPrompt =
              `${controlPart}\n\n` +
              `[ATTACHED CONTEXT FILE]: Complete tool outputs, workspace snapshots, and loaded skill references for this turn are attached in \`${dataFileName}\` (${Math.round(dataPart.length / 1024)} KB). Read the attached file carefully and execute the next step now using the exact <blindbox_*> XML protocol tags.`;
            await injectAndSubmitPrompt(adapter, hybridPrompt, win);
            return;
          }
        }
      }
    }
    await injectAndSubmitPrompt(adapter, mergedClean, win);
    return;
  }

  if (fullText.length > LARGE_DOM_PROMPT_THRESHOLD) {
    const res = attachTextAsFile(adapter, attachName, fullText, win);
    if (res.attached) {
      const ready = await waitForUploadReady(adapter, 1, 15_000);
      if (ready) {
        await new Promise((r) => setTimeout(r, 350));
        if (hasMountedTextAttachmentChip(adapter, attachName)) {
          await injectAndSubmitPrompt(adapter, shortDirective, win);
          return;
        }
      }
    }
  }
  await injectAndSubmitPrompt(adapter, fullText, win);
}

export type ContentJobResponse =
  | {
      ok: true;
      artifact: string;
      summary: string;
      checksum_sha256: string;
      result_kind: JobResultKind;
      executed_provider?: string;
      executed_model?: string;
      executed_lane?: string;
    }
  | {
      ok: false;
      error_code: string;
      detail: string;
      alert_reason?: AlertReason;
    };

function resolveExecutedMeta(
  adapter: WorkerDomAdapter,
  win: Window & typeof globalThis,
  requestedModel?: string | null
): { executed_provider: string; executed_model: string; executed_lane: string } {
  const provider = detectProviderFromUrl(win.location?.href);
  const live = (adapter.getActiveModelName?.() ?? "").trim();
  const req = (requestedModel ?? "").trim();
  const liveClean =
    live && req && live.toLowerCase() !== "auto" && req.toLowerCase().includes("helium") && !/helium|heli|hydrogen/i.test(live)
      ? req
      : live || req || provider;
  return {
    executed_provider: provider,
    executed_model: liveClean,
    executed_lane: "chrome_tab",
  };
}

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
let activeJobAbort: { aborted: boolean } | null = null;
let activeExecutionSeq = 0;
let jobExecutionActive = false;
let isDedicatedWorkerMarked = false;
const lastSentLearnedHeaders = new Map<string, string>();

function mergeSelectorList(base?: string[], extra?: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of [...(base ?? []), ...(extra ?? [])]) {
    const clean = (s ?? "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function mergeSelectorConfigs(
  base: ExternalSelectorConfig,
  override: ExternalSelectorConfig
): ExternalSelectorConfig {
  return {
    ...base,
    ...override,
    inputSelectors: mergeSelectorList(base.inputSelectors, override.inputSelectors),
    submitSelectors: mergeSelectorList(base.submitSelectors, override.submitSelectors),
    streamingSelectors: mergeSelectorList(base.streamingSelectors, override.streamingSelectors),
    responseContainerSelectors: mergeSelectorList(
      base.responseContainerSelectors,
      override.responseContainerSelectors
    ),
    responseItemSelectors: mergeSelectorList(base.responseItemSelectors, override.responseItemSelectors),
    fileInputSelectors: mergeSelectorList(base.fileInputSelectors, override.fileInputSelectors),
    dropZoneSelectors: mergeSelectorList(base.dropZoneSelectors, override.dropZoneSelectors),
    newChatSelectors: mergeSelectorList(base.newChatSelectors, override.newChatSelectors),
    captchaSelectors: mergeSelectorList(base.captchaSelectors, override.captchaSelectors),
    sessionExpiredSelectors: mergeSelectorList(
      base.sessionExpiredSelectors,
      override.sessionExpiredSelectors
    ),
    rateLimitSelectors: mergeSelectorList(base.rateLimitSelectors, override.rateLimitSelectors),
    alertBannerSelectors: mergeSelectorList(base.alertBannerSelectors, override.alertBannerSelectors),
    quotaBannerSelectors: mergeSelectorList(base.quotaBannerSelectors, override.quotaBannerSelectors),
    tierBadgeSelectors: mergeSelectorList(base.tierBadgeSelectors, override.tierBadgeSelectors),
    modelPickerSelectors: mergeSelectorList(base.modelPickerSelectors, override.modelPickerSelectors),
    modelOptionSelectors: mergeSelectorList(base.modelOptionSelectors, override.modelOptionSelectors),
  };
}

function enableDedicatedWorkerTitleTag(): void {
  if (typeof document === "undefined") return;
  const prefix = "[OrbitWorker] ";
  const applyTag = () => {
    try {
      const cur = (document.title || "Worker").replace(/orbitagents/gi, "Worker");
      if (!cur.startsWith(prefix)) {
        const clean = cur.replace(/\s*\[OrbitWorker\]\s*/g, " ").trim() || "Worker";
        document.title = `${prefix}${clean}`;
      }
    } catch {
      // ignore title write errors
    }
  };
  applyTag();
  if (isDedicatedWorkerMarked) return;
  isDedicatedWorkerMarked = true;
  try {
    const observeRoot = document.head ?? document.documentElement;
    if (observeRoot && typeof MutationObserver !== "undefined") {
      const obs = new MutationObserver(() => applyTag());
      obs.observe(observeRoot, { childList: true, characterData: true, subtree: true });
    }
    if (typeof window !== "undefined" && typeof setInterval === "function") {
      const t = setInterval(applyTag, 1500) as unknown as { unref?: () => void };
      t?.unref?.();
    }
  } catch {
    // ignore observer error
  }
}

try {
  if (typeof window !== "undefined" && (window.location?.hash ?? "").includes("orbit_worker=1")) {
    enableDedicatedWorkerTitleTag();
  }
} catch {
  // ignore
}

function describeSubmitBtn(adapter: WorkerDomAdapter): string {
  const b = adapter.getSubmitButton();
  if (!b) return "btn=null";
  const lbl = (b.getAttribute("aria-label") ?? "").slice(0, 28);
  const cls = (b.className ?? "").toString().slice(0, 28);
  const dis = Boolean(b.disabled) || b.getAttribute("aria-disabled") === "true";
  return `btn=[${lbl}|${cls}|dis=${dis}]`;
}

function retrySubmitClick(adapter: WorkerDomAdapter, win: Window & typeof globalThis): void {
  if (adapter.isStreaming()) return;
  const inp = adapter.getInputElement();
  if (inp) {
    const strayOverlay = inp.ownerDocument?.querySelector<HTMLElement>(".cdk-overlay-backdrop");
    if (strayOverlay) {
      try {
        strayOverlay.click();
      } catch {
        // ignore
      }
    }
    inp.focus();
    const stuckText = (
      (inp as HTMLTextAreaElement).value ??
      inp.textContent ??
      ""
    ).trim();
    // Re-sync Quill / Angular FormControl state: if Send button is still unmounted (btn=null because
    // Angular still sees an empty FormControl and shows Microphone), re-select all and re-insert text!
    if (stuckText.length > 0 && !(inp instanceof win.HTMLTextAreaElement || inp instanceof win.HTMLInputElement)) {
      try {
        const missingBtn = !adapter.getSubmitButton();
        const sel = win.getSelection?.();
        if (sel && win.document?.createRange) {
          const range = win.document.createRange();
          range.selectNodeContents(inp);
          if (!missingBtn) range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        if (missingBtn && typeof win.document?.execCommand === "function") {
          win.document.execCommand("insertText", false, stuckText);
        }
        if (typeof win.DataTransfer === "function" && typeof win.ClipboardEvent === "function") {
          const dt = new win.DataTransfer();
          dt.setData("text/plain", missingBtn ? stuckText : " ");
          inp.dispatchEvent(new win.ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
        }
        if (typeof win.InputEvent === "function") {
          inp.dispatchEvent(new win.InputEvent("input", { bubbles: true, inputType: "insertText", data: " " }));
        }
      } catch {
        // ignore
      }
    } else {
      inp.dispatchEvent(new win.Event("input", { bubbles: true }));
    }
  }
  const btn = adapter.getSubmitButton();
  const isStopBtn = (b: HTMLButtonElement): boolean => {
    if (b.classList.contains("stop")) return true;
    if (b.querySelector('mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"]')) return true;
    const m = ((b.getAttribute("aria-label") ?? "") + " " + (b.className ?? "")).toLowerCase();
    return /\b(stop|dừng|ngừng|cancel|abort)\b/i.test(m);
  };
  if (btn && !btn.disabled && btn.getAttribute("aria-disabled") !== "true" && !isStopBtn(btn) && !adapter.isStreaming()) {
    const strayBackdrop = btn.ownerDocument?.querySelector<HTMLElement>(".cdk-overlay-backdrop");
    if (strayBackdrop) {
      try {
        strayBackdrop.click();
      } catch {
        // ignore
      }
    }
    const MouseEv = win.MouseEvent ?? win.Event;
    for (const evName of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
      try {
        btn.dispatchEvent(new MouseEv(evName, { bubbles: true, cancelable: true }));
      } catch {
        // ignore
      }
    }
    btn.click();
  }
  if (!adapter.isStreaming() && inp && typeof win.KeyboardEvent === "function") {
    const enterInit: KeyboardEventInit = {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
    };
    inp.dispatchEvent(new win.KeyboardEvent("keydown", enterInit));
    inp.dispatchEvent(new win.KeyboardEvent("keyup", enterInit));
  }
}

async function loadPackagedSelectorsIfAvailable(): Promise<void> {
  if (typeof chrome === "undefined" || !chrome.runtime?.getURL) return;
  try {
    const url = chrome.runtime.getURL("selectors.json");
    const resp = await fetch(url);
    if (resp.ok) {
      const cfg = (await resp.json()) as ExternalSelectorConfig;
      if (cfg && Array.isArray(cfg.inputSelectors)) {
        // Union-merge so a stale selectors.json on disk can NEVER erase newer built-in selectors!
        activeSelectorConfig = mergeSelectorConfigs(DEFAULT_EXTERNAL_SELECTORS, cfg);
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
  const mySeq = ++activeExecutionSeq;
  jobExecutionActive = true;
  try {
    return await executeWorkerJobInner(cmd, opts, mySeq);
  } finally {
    if (activeExecutionSeq === mySeq) {
      jobExecutionActive = false;
    }
  }
}

async function executeWorkerJobInner(
  cmd: DispatchJobCommand,
  opts: ExecuteJobOptions = {},
  mySeq = ++activeExecutionSeq
): Promise<ContentJobResponse> {
  enableDedicatedWorkerTitleTag();
  // Abort any prior orphaned job wait loop in this tab immediately at entry so timers never collide
  if (activeJobAbort) {
    activeJobAbort.aborted = true;
    activeJobAbort = null;
  }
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
  const netTap = createNetTapHandle(win);
  let wrappedPrompt = "";
  let modelSelectDiag = "";
  try {
    // Defensive slow-network hydration guard: wait up to 25s for Gemini's composer input to mount
    // before attempting model selection or prompt injection!
    if (!adapter.getInputElement()) {
      const waitDeadline = Date.now() + 25_000;
      while (!adapter.getInputElement() && Date.now() < waitDeadline) {
        adapter.tryDismissOnboardingOrConsentDialog?.();
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    if (adapter.tryDismissOnboardingOrConsentDialog?.()) {
      await new Promise((r) => setTimeout(r, 350));
    }
    const isRealGeminiTab =
      (win.location?.href ?? "").includes("gemini.google.com") &&
      typeof chrome !== "undefined" &&
      Boolean(chrome.runtime?.id);
    // v4.0.0 Cold-Tab WebChannel Readiness Gate:
    // On freshly awakened Gemini tabs (from park.html or hard reload), Angular mounts <rich-textarea>
    // at ~1s and early batchexecute RPCs (`VxUbXb`/`MyzX6c`/`ESY5D`) complete by ~2.5s — WELL BEFORE
    // Google's real-time WebChannel (`processSession` / `chooseServer` / `multi-watch` / GraphQL)
    // finishes connecting (~4-8s). Submitting before WebChannel handshake completes causes Classic
    // Angular to render <user-query> + Stop button into a dead channel (`mr=0` forever!).
    if (isRealGeminiTab && typeof win.performance?.now === "function" && win.performance.now() < 12_000) {
      const bootDeadline = Date.now() + 7_500;
      const hasRealtimeChannelReady = (): boolean => {
        try {
          if (win.performance.now() < 3_800) return false;
          const entries = win.performance.getEntriesByType?.("resource") ?? [];
          let hasRealtime = false;
          for (let i = entries.length - 1; i >= 0; i--) {
            const n = entries[i]?.name ?? "";
            if (/processSession|multi-watch\/channel|executeGraphqlStream|GEMINI_WEB_GRAPHQL\/executeQuery|punctual\/v1\/chooseServer/i.test(n)) {
              hasRealtime = true;
              break;
            }
          }
          return hasRealtime;
        } catch {
          return true;
        }
      };
      while (!hasRealtimeChannelReady() && Date.now() < bootDeadline) {
        await new Promise((r) => setTimeout(r, 200));
      }
      await new Promise((r) => setTimeout(r, 650));
    }
    if (cmd.gemini_mode === "chat" || cmd.gemini_mode === "task") {
      await adapter.selectSessionMode?.(cmd.gemini_mode);
    }
    const requestedModel = (cmd.selected_model ?? "").trim();
    const reqLower = requestedModel.toLowerCase();
    if (requestedModel && reqLower !== "follow" && reqLower !== "global") {
      if (typeof adapter.selectModelDetailed === "function") {
        let mRes = await adapter.selectModelDetailed(requestedModel);
        const retryDelays = [450, 650, 850, 1000];
        for (
          let retry = 0;
          retry < retryDelays.length && (!mRes.ok || !mRes.base_matched) && !mRes.downgraded_to_auto;
          retry++
        ) {
          await new Promise((r) => setTimeout(r, retryDelays[retry]));
          mRes = await adapter.selectModelDetailed(requestedModel);
        }
        if (mRes.ok && mRes.base_matched) {
          lastVerifiedEffort = {
            baseKind: resolveSemanticTier(requestedModel),
            effort: parseModelEffort(requestedModel) ?? "",
          };
          // Brief Angular menu/state settle after an actual model or effort switch (fast_skip stays 0ms)
          const didClickSwitch =
            Boolean(mRes.diag) &&
            !mRes.diag.includes("fast_skip") &&
            (mRes.diag.includes("baseClick=") || mRes.diag.includes("effort=true/"));
          if (didClickSwitch) {
            await new Promise((r) => setTimeout(r, isRealGeminiTab ? 700 : 250));
          }
        }
        if (mRes.active_model) {
          modelSelectDiag = `${mRes.active_model}${mRes.verified_effort ? `/${mRes.verified_effort}` : ""}`;
        }
        try {
          if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
            void chrome.runtime.sendMessage({
              type: "CONTENT_KEEPALIVE",
              job_id: cmd.job_id,
              diag: `[MODEL] t0 req=${requestedModel} ok=${mRes.ok} base=${mRes.base_matched} eff=${mRes.effort_matched} ver=${mRes.verified_effort ?? "none"} act=${mRes.active_model ?? "none"} diag=${(mRes.diag ?? "").slice(0, 140)}`,
            });
          }
        } catch {
          // ignore diag send error
        }
        // v3.6.3 Strict Tier Lock: NEVER silently execute a Pro/Neon/Opus request on a Fast/Heli tab
        // when the model picker failed to switch (unless genuinely downgraded_to_auto due to 0% quota).
        const wantsProTier = /\b(neon|pro|ultra|opus|sonnet|r1|reasoner)\b/i.test(reqLower);
        const actualLower = (mRes.active_model || adapter.getActiveModelName() || "").toLowerCase();
        const stuckOnFastTier = /\b(heli|helium|hydro|hydrogen|flash|haiku|fast|v3)\b/i.test(actualLower);
        if (wantsProTier && stuckOnFastTier && !mRes.base_matched && !mRes.downgraded_to_auto) {
          netTap.dispose();
          return {
            ok: false,
            error_code: "MODEL_SWITCH_MISMATCH",
            detail: `Requested "${requestedModel}" but tab remained on "${mRes.active_model || actualLower}" after ${retryDelays.length + 1} attempts`,
            alert_reason: "DOM_ERROR",
          };
        }
      } else {
        await adapter.selectModel(requestedModel);
      }
    }
    adapter.tryDismissOnboardingOrConsentDialog?.();
    const attachRes = attachContextFiles(adapter, cmd.context_payloads ?? [], win);
    if (attachRes.attachedCount > 0) {
      const uploadedOk = await waitForUploadReady(
        adapter,
        attachRes.attachedCount,
        180_000,
        (statusLabel) => {
          try {
            if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
              void chrome.runtime.sendMessage({
                type: "STREAM_PROGRESS",
                job_id: cmd.job_id,
                text_preview: "",
                thinking_chars: 0,
                total_chars: 0,
                status_label: statusLabel,
              });
            }
          } catch {
            // ignore
          }
        }
      );
      if (!uploadedOk) {
        netTap.dispose();
        return {
          ok: false,
          error_code: "UPLOAD_TIMEOUT",
          detail: `Timed out (180s) waiting for ${attachRes.attachedCount} attached file(s) to finish uploading on Gemini`,
        };
      }
    }
    const contextBlock = formatContextFilesForPrompt(cmd.context_payloads ?? []);
    const fullInstruction = contextBlock
      ? `${contextBlock}${cmd.instruction_text ?? ""}`
      : cmd.instruction_text ?? "";
    wrappedPrompt = buildWorkerPrompt(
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
    // Learn live Gemini 4 model headers from StreamGenerate/GenerateContent AND Gemini 4 batchexecute RPCs
    // (PCck7e/ESY5D/VxUbXb/aPya6c), validated strictly against requestedModel [arr[14], arr[15]] in ZeroDomClient & Broker!
    const learnedHeaderUnsub = netTap.subscribe((ev) => {
      if (ev.kind === "diag") return;
      const isGenOrBatch =
        Boolean(ev.requestUrl && ev.requestUrl.includes("StreamGenerate")) ||
        Boolean(ev.endpoint && /StreamGenerate|GenerateContent|batchexecute/i.test(ev.endpoint));
      if (ev.modelHeader && isGenOrBatch && typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
        const activeLabel = requestedModel || detectQuotaFromDocument(win.document)?.active_model || "";
        if (activeLabel) {
          // Deduplicate per (model, normalized header without per-request UUID at arr[16]) to stop 6-13x IPC/disk spam!
          const dedupSig = (() => {
            try {
              const arr = JSON.parse(ev.modelHeader);
              if (Array.isArray(arr) && arr.length > 16) {
                arr[4] = null;
                arr[16] = "0";
                return JSON.stringify(arr);
              }
            } catch {
              // ignore
            }
            return ev.modelHeader;
          })();
          if (lastSentLearnedHeaders.get(activeLabel) === dedupSig) return;
          lastSentLearnedHeaders.set(activeLabel, dedupSig);
          try {
            void chrome.runtime.sendMessage({
              type: "LEARNED_MODEL_HEADER",
              model: activeLabel,
              header: ev.modelHeader,
              endpoint_url: ev.requestUrl || "",
            });
          } catch {
            // ignore
          }
        }
      }
    });
    if (mySeq !== activeExecutionSeq) {
      netTap.dispose();
      return {
        ok: false,
        error_code: "JOB_CANCELLED",
        detail: "Superseded by newer EXECUTE_JOB before prompt submit",
      };
    }
    const jobAttachDirective = `Read the full task prompt & context attached in \`job_${cmd.job_id.slice(-6)}_prompt.txt\` and execute it immediately following the exact <blindbox_*> protocol tags (job_id="${cmd.job_id}", nonce="${cmd.delimiter_nonce}").`;
    adapter.setLastSentPrompt?.(wrappedPrompt);
    // Reset NetTap right before submit so recentEvents contains ONLY this turn's network stream
    // (never stale model-switch RPCs or prior-turn frames).
    netTap.reset?.();
    const submitStartAt = Date.now();
    await submitPromptWithAutoAttach(
      adapter,
      wrappedPrompt,
      `job_${cmd.job_id.slice(-6)}_prompt.txt`,
      jobAttachDirective,
      win
    );
    try {
      if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
        const inpAfter = adapter.getInputElement();
        const inLenAfter = inpAfter
          ? ((inpAfter as HTMLTextAreaElement).value ?? inpAfter.textContent ?? "").trim().length
          : -1;
        void chrome.runtime.sendMessage({
          type: "CONTENT_KEEPALIVE",
          job_id: cmd.job_id,
          diag: `[SUBMIT] ms=${Date.now() - submitStartAt} len=${wrappedPrompt.length} inAfter=${inLenAfter} stream=${adapter.isStreaming()} ${describeSubmitBtn(adapter)}`,
        });
      }
    } catch {
      // ignore diag error
    }
    setTimeout(() => learnedHeaderUnsub(), 15_000);
  } catch (err) {
    netTap.dispose();
    return {
      ok: false,
      error_code: "DOM_ERROR",
      detail: err instanceof Error ? err.message : String(err),
      alert_reason: "DOM_ERROR",
    };
  }

  // Cancel any orphaned prior waitForCompletion if another request entered concurrently
  if (activeJobAbort !== null) {
    (activeJobAbort as { aborted: boolean }).aborted = true;
  }
  const abortSignal = { aborted: false };
  activeJobAbort = abortSignal;

  let outcome!: CompletionOutcome;
  const activeTabProvider = detectProviderFromUrl(win.location?.href);
  const isInPlaceSelfHealable = (o: CompletionOutcome): boolean => {
    if (o.kind === "alert") {
      // NEVER click Regenerate inside a poisoned chat after a capability/safety refusal —
      // break immediately (2s) so the broker rotates cleanly to a fresh profile instead of burning 110s!
      if (
        /mô hình ngôn ngữ|trí tuệ nhân tạo dựa trên văn bản|không được lập trình|nằm ngoài khả năng|language model|text-based ai|outside the purpose|having a hard time fulfilling|can i help you with something else/i.test(
          o.alert.detail
        )
      ) {
        return false;
      }
      return /transient server error|something went wrong|an error occurred|gặp lỗi khi thực hiện|couldn't (?:process|generate|complete)/i.test(
        o.alert.detail
      );
    }
    if (o.kind === "malformed") {
      return /generic refusal|just a (?:large )?language model|chỉ là một mô hình ngôn ngữ|không thể (?:giúp|trợ giúp|truy cập)/i.test(
        o.detail
      );
    }
    return false;
  };
  let curIgnoreText = previousText.trim().length > 0 ? previousText : undefined;
  const reqModelForDepth = (cmd.selected_model ?? "").trim();
  const isExplicitLowEffort = /\(\s*low\s*\)|\blow\b|\bthấp\b/i.test(reqModelForDepth);
  const isDeepThinkingJob =
    !isExplicitLowEffort &&
    /\b(neon|pro|high|max|extended|ultra|carbon|r1|opus)\b/i.test(reqModelForDepth);
  const isUltraDeepJob =
    !isExplicitLowEffort &&
    (/\b(high|max|extended|ultra|carbon|r1|opus)\b/i.test(reqModelForDepth) ||
      (/\b(neon|pro)\b/i.test(reqModelForDepth) && !/\b(low|medium)\b/i.test(reqModelForDepth)));
  try {
    // At most 1 in-place self-heal retry per profile, and ONLY for fast (<45s) transient glitches —
    // NEVER burn another 3-4 minutes regenerating a slow deep-thinking safety/fulfillment refusal
    // ("having a hard time fulfilling") on the exact same unchanged prompt!
    for (let healAttempt = 0; healAttempt <= 1; healAttempt++) {
      const attemptStartedAt = Date.now();
      outcome = await waitForCompletion(adapter, {
        jobId: cmd.job_id,
        delimiterNonce: cmd.delimiter_nonce,
        debounceMs: opts.debounceMs,
        malformedGraceMs: opts.malformedGraceMs,
        timeoutMs: opts.timeoutMs,
        pollIntervalMs: opts.pollIntervalMs,
        ignoreText: curIgnoreText,
        autoApproveTask: cmd.gemini_mode === "task",
        isDeepThinking: isDeepThinkingJob,
        isUltraDeepThinking: isUltraDeepJob,
        onRetryUnsent: () => retrySubmitClick(adapter, win),
        onSilentDropRetry: () =>
          submitPromptWithAutoAttach(
            adapter,
            wrappedPrompt,
            `job_${cmd.job_id.slice(-6)}_retry.txt`,
            `Read the attached prompt file and respond now using job_id="${cmd.job_id}" nonce="${cmd.delimiter_nonce}".`,
            win
          ),
        silentDropDetectMs: activeTabProvider === "gemini" ? undefined : 60_000,
        getDiag: () => `${describeSubmitBtn(adapter)}${modelSelectDiag ? `; model=[${modelSelectDiag}]` : ""}`,
        abortSignal,
        win,
        netTap: activeTabProvider === "gemini" ? netTap : undefined,
        MutationObserverCtor: win.MutationObserver,
      });
      const attemptElapsedMs = Date.now() - attemptStartedAt;
      const isPureServerGlitch =
        outcome.kind === "alert" &&
        /seem to be encountering an error|something went wrong|an error occurred|encountered an error doing what you asked|gặp lỗi khi thực hiện|đã xảy ra lỗi/i.test(
          outcome.alert.detail
        ) &&
        !/having a hard time fulfilling/i.test(outcome.alert.detail);
      const maxHealWindowMs = isPureServerGlitch ? 150_000 : 45_000;
      if (
        healAttempt >= 1 ||
        abortSignal.aborted ||
        !isInPlaceSelfHealable(outcome) ||
        attemptElapsedMs >= maxHealWindowMs
      ) {
        break;
      }
      // In-place self-heal on the SAME conversation tab:
      // 1) Snapshot rejected error text to ignore on next pass
      // 2) Reset NetTap so stale `done` events from attempt 0 NEVER replay into attempt 1
      // 3) Cool off 1.5s before retrying so Gemini's rate/transient gate settles
      const rejectedText = adapter.getLatestResponseText();
      if (rejectedText.trim().length > 0) {
        curIgnoreText = rejectedText;
      }
      netTap.reset?.();
      const healDelayMs = outcome.kind === "alert" ? 3_500 : 1_800;
      await new Promise((r) => setTimeout(r, healDelayMs));
      if (abortSignal.aborted) break;
      const regenClicked = Boolean(await adapter.clickRegenerateButton?.());
      if (regenClicked) {
        const waitStart = Date.now();
        while (!adapter.isStreaming() && Date.now() - waitStart < 1_500) {
          await new Promise((r) => setTimeout(r, 120));
        }
        continue;
      }
      if (adapter.isStreaming()) {
        adapter.clickStopButton?.();
        const stopWait = Date.now() + 2_500;
        while (adapter.isStreaming() && Date.now() < stopWait) {
          await new Promise((r) => setTimeout(r, 120));
        }
      }
      // v4.0.0 Clean New-Chat In-Place Retry on Gemini 4 Server Glitches (`containsFallback`):
      // Sending a Turn-2 `[SELF-HEAL RETRY]` inside an already-rejected Gemini 4 Neon chat almost
      // always triggers `containsFallback` a second time. When `Regenerate` isn't mounted (React UI)
      // and no binary attachments need re-uploading, click `New Chat` to open a clean un-poisoned
      // chat on the SAME profile and cleanly re-submit `wrappedPrompt` (zero profile switch!).
      if (
        activeTabProvider === "gemini" &&
        isPureServerGlitch &&
        cmd.context_files.length === 0 &&
        adapter.clickNewChat?.()
      ) {
        await new Promise((r) => setTimeout(r, 900));
        if (abortSignal.aborted) break;
        curIgnoreText = undefined;
        if (cmd.selected_model && cmd.selected_model.trim().length > 0 && adapter.selectModelDetailed) {
          try {
            await adapter.selectModelDetailed(cmd.selected_model.trim());
          } catch {
            // best-effort model sync after New Chat
          }
        }
        netTap.reset?.();
        const retryAttachDirective = `Read the full task prompt & context attached in \`job_${cmd.job_id.slice(-6)}_prompt.txt\` and execute it immediately following the exact <blindbox_*> protocol tags (job_id="${cmd.job_id}", nonce="${cmd.delimiter_nonce}").`;
        await submitPromptWithAutoAttach(
          adapter,
          wrappedPrompt,
          `job_${cmd.job_id.slice(-6)}_prompt.txt`,
          retryAttachDirective,
          win
        );
        continue;
      }
      const healNudge = `[SELF-HEAL RETRY]\nPlease complete the task requested above directly and wrap your response inside <blindbox_out job_id="${cmd.job_id}" nonce="${cmd.delimiter_nonce}">...</blindbox_out> (or use <blindbox_request> if you need local tool output).`;
      await injectAndSubmitPrompt(adapter, healNudge, win);
      await new Promise((r) => setTimeout(r, 600));
      const inpCheck = adapter.getInputElement();
      const stuckAfterHeal = inpCheck
        ? ((inpCheck as HTMLTextAreaElement).value ?? inpCheck.textContent ?? "").trim().length
        : 0;
      if (stuckAfterHeal > 20) {
        retrySubmitClick(adapter, win);
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  } finally {
    netTap.dispose();
  }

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

  const execMeta = resolveExecutedMeta(adapter, win, cmd.selected_model);
  if (outcome.result.kind === "request") {
    const checksum = await computeSha256Hex(outcome.result.requestXml);
    return {
      ok: true,
      artifact: outcome.result.requestXml,
      summary: "",
      checksum_sha256: checksum,
      result_kind: "request",
      ...execMeta,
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
      ...execMeta,
    };
  }

  const checksum = await computeSha256Hex(outcome.result.artifact);
  return {
    ok: true,
    artifact: outcome.result.artifact,
    summary: outcome.result.summary,
    checksum_sha256: checksum,
    result_kind: "artifact",
    ...execMeta,
  };
}

export async function executeFollowupTurn(
  cmd: FollowupPromptCommand,
  opts: ExecuteJobOptions = {}
): Promise<ContentJobResponse> {
  if (activeJobAbort) {
    activeJobAbort.aborted = true;
    activeJobAbort = null;
  }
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

  // Wait briefly for any prior turn's Stop-button teardown before injecting the follow-up prompt.
  // Since the prior turn already returned a complete closed protocol response, never burn 60-90s
  // on a lingering Stop button or hidden-tab UI freeze: click Stop at 2.5s and proceed by 5s!
  const settleStart = Date.now();
  const settleDeadline = settleStart + 5_000;
  let waitedForStream = false;
  let forcedStop = false;
  while (adapter.isStreaming() && Date.now() < settleDeadline) {
    waitedForStream = true;
    if (!forcedStop && Date.now() - settleStart >= 2_500) {
      forcedStop = true;
      adapter.clickStopButton?.();
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  await new Promise((r) => setTimeout(r, waitedForStream ? 250 : 80));

  const previousText = adapter.getLatestResponseText();
  const netTap = createNetTapHandle(win);
  let followupShortDirective = "";
  try {
    // Defensive slow-network hydration guard: wait up to 25s for Gemini's composer input to mount
    // before attempting model selection or prompt injection!
    if (!adapter.getInputElement()) {
      const waitDeadline = Date.now() + 25_000;
      while (!adapter.getInputElement() && Date.now() < waitDeadline) {
        adapter.tryDismissOnboardingOrConsentDialog?.();
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    if (adapter.tryDismissOnboardingOrConsentDialog?.()) {
      await new Promise((r) => setTimeout(r, 200));
    }
    // v3.8.0 Follow-up Model Integrity + Same-Model Adaptive Effort Guard:
    // - Prevents silent mid-job model drift (e.g. Neon High -> Helium High between turns).
    // - Fast 0ms no-op when picker & `lastVerifiedEffort` already match (fixes Gemini 4 "Neon"
    //   label re-opening menu on every Neon Low/Medium turn!).
    // - Supports Same-Model Adaptive Effort (`High/Medium -> Low` on the SAME model family)
    //   when `cmd.adaptive_low_effort` is set for mechanical/summary turns!
    const rawFollowupModel = (cmd.selected_model ?? "").trim();
    const requestedFollowupModel =
      cmd.adaptive_low_effort && rawFollowupModel && /\((?:high|medium)\)|\b(?:high|medium)\b/i.test(rawFollowupModel)
        ? rawFollowupModel
            .replace(/\((?:high|medium)\)/gi, "(Low)")
            .replace(/\b(?:high|medium)\b/gi, "Low")
        : rawFollowupModel;
    const reqFollowLower = requestedFollowupModel.toLowerCase();
    if (
      requestedFollowupModel &&
      reqFollowLower !== "follow" &&
      reqFollowLower !== "global" &&
      typeof adapter.selectModelDetailed === "function"
    ) {
      const curActive = (adapter.getActiveModelName?.() ?? "").trim();
      const curTier = curActive ? resolveSemanticTier(curActive) : "custom";
      const reqTier = resolveSemanticTier(requestedFollowupModel);
      const reqEffort = parseModelEffort(requestedFollowupModel) ?? "";
      const curEffort = parseModelEffort(curActive) ?? "";
      const curLow = curActive.toLowerCase();
      const alreadyVerifiedLowOrMed =
        (reqEffort === "low" || reqEffort === "medium") &&
        curEffort === "" &&
        lastVerifiedEffort !== null &&
        lastVerifiedEffort.baseKind === reqTier &&
        lastVerifiedEffort.effort === reqEffort;
      const needsResync =
        !curActive ||
        (reqTier !== "custom" && curTier !== reqTier) ||
        (reqEffort === "high" && !/\bhigh\b|\bcao\b/i.test(curLow)) ||
        (reqEffort === "low" && !alreadyVerifiedLowOrMed && curEffort !== "low") ||
        (reqEffort === "medium" && !alreadyVerifiedLowOrMed && curEffort !== "medium");
      if (needsResync) {
        const syncRes = await adapter.selectModelDetailed(requestedFollowupModel).catch(() => null);
        if (syncRes?.ok && syncRes.base_matched) {
          lastVerifiedEffort = {
            baseKind: reqTier,
            effort: reqEffort,
          };
          const didClickSwitch =
            Boolean(syncRes.diag) &&
            !syncRes.diag.includes("fast_skip") &&
            (syncRes.diag.includes("baseClick=") || syncRes.diag.includes("effort=true/"));
          if (didClickSwitch) {
            await new Promise((r) => setTimeout(r, 350));
          }
        }
        try {
          if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
            void chrome.runtime.sendMessage({
              type: "CONTENT_KEEPALIVE",
              job_id: cmd.job_id,
              diag: `[MODEL] t${cmd.turn_index} req=${requestedFollowupModel} ok=${syncRes?.ok ?? false} base=${syncRes?.base_matched ?? false} eff=${syncRes?.effort_matched ?? false} ver=${syncRes?.verified_effort ?? "none"} act=${syncRes?.active_model ?? "none"} diag=${(syncRes?.diag ?? "").slice(0, 140)}`,
            });
          }
        } catch {
          // ignore diag send error
        }
      }
    }
    if (cmd.context_payloads && cmd.context_payloads.length > 0) {
      const attachRes = attachContextFiles(adapter, cmd.context_payloads, win);
      if (attachRes.attachedCount > 0) {
        const uploadedOk = await waitForUploadReady(
          adapter,
          attachRes.attachedCount,
          180_000,
          (statusLabel) => {
            try {
              if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
                void chrome.runtime.sendMessage({
                  type: "STREAM_PROGRESS",
                  job_id: cmd.job_id,
                  text_preview: "",
                  thinking_chars: 0,
                  total_chars: 0,
                  status_label: statusLabel,
                });
              }
            } catch {
              // ignore
            }
          }
        );
        if (!uploadedOk) {
          netTap.dispose();
          return {
            ok: false,
            error_code: "UPLOAD_TIMEOUT",
            detail: `Timed out (180s) waiting for ${attachRes.attachedCount} attached file(s) to finish uploading on Gemini`,
          };
        }
      }
    }
    const followupAttachName = `tool_results_turn${cmd.turn_index}.txt`;
    const tailAnchorIdx = Math.max(
      cmd.prompt_text.lastIndexOf("\n[USER GOAL]:"),
      cmd.prompt_text.lastIndexOf("\nTask context:")
    );
    const tailTagIdx = Math.max(
      cmd.prompt_text.lastIndexOf("\n\n[T"),
      cmd.prompt_text.lastIndexOf("\n\nContinue in ")
    );
    const footerStart =
      tailAnchorIdx >= 0
        ? tailAnchorIdx
        : tailTagIdx >= 0
          ? tailTagIdx
          : Math.max(0, cmd.prompt_text.length - 600);
    followupShortDirective = `Full tool results for Turn ${cmd.turn_index} are attached in \`${followupAttachName}\`. Read the attached file carefully and continue now:\n${cmd.prompt_text.slice(footerStart).trim()}`;
    adapter.setLastSentPrompt?.(cmd.prompt_text);
    // Reset NetTap right before submit so Turn-N+1 waitForCompletion never replays Turn-N or model-switch frames.
    netTap.reset?.();
    await submitPromptWithAutoAttach(
      adapter,
      cmd.prompt_text,
      followupAttachName,
      followupShortDirective,
      win
    );
  } catch (err) {
    netTap.dispose();
    return {
      ok: false,
      error_code: "DOM_ERROR",
      detail: err instanceof Error ? err.message : String(err),
      alert_reason: "DOM_ERROR",
    };
  }

  if (activeJobAbort !== null) {
    (activeJobAbort as { aborted: boolean }).aborted = true;
  }
  const abortSignal = { aborted: false };
  activeJobAbort = abortSignal;

  let outcome!: CompletionOutcome;
  const followupProvider = detectProviderFromUrl(win.location?.href);
  const isFollowupSelfHealable = (o: CompletionOutcome): boolean => {
    if (o.kind === "alert") {
      return /transient server error|having a hard time fulfilling|something went wrong|an error occurred|gặp lỗi khi thực hiện|couldn't (?:process|generate|complete)/i.test(
        o.alert.detail
      );
    }
    if (o.kind === "malformed") {
      return /generic refusal|just a (?:large )?language model|chỉ là một mô hình ngôn ngữ|không thể (?:giúp|trợ giúp|truy cập)/i.test(
        o.detail
      );
    }
    return false;
  };
  let curFollowupIgnoreText = previousText;
  const effectiveFollowupDepthModel =
    cmd.adaptive_low_effort
      ? (cmd.selected_model ?? "").replace(/\((?:high|medium)\)/gi, "(Low)").replace(/\b(?:high|medium)\b/gi, "Low")
      : (cmd.selected_model ?? "");
  const isDeepThinkingFollowup =
    /\b(neon|pro|high|max|extended|ultra|carbon|r1|opus)\b/i.test(effectiveFollowupDepthModel);
  const isUltraDeepFollowup =
    /\b(high|max|extended|ultra|carbon|r1|opus)\b/i.test(effectiveFollowupDepthModel) ||
    (/\b(neon|pro)\b/i.test(effectiveFollowupDepthModel) && !/\b(low|medium)\b/i.test(effectiveFollowupDepthModel));
  try {
    for (let healAttempt = 0; healAttempt <= 1; healAttempt++) {
      const attemptStartedAt = Date.now();
      outcome = await waitForCompletion(adapter, {
        jobId: cmd.job_id,
        delimiterNonce: cmd.delimiter_nonce,
        debounceMs: opts.debounceMs,
        malformedGraceMs: opts.malformedGraceMs,
        timeoutMs: opts.timeoutMs,
        pollIntervalMs: opts.pollIntervalMs,
        ignoreText: curFollowupIgnoreText,
        isDeepThinking: isDeepThinkingFollowup,
        isUltraDeepThinking: isUltraDeepFollowup,
        onRetryUnsent: () => retrySubmitClick(adapter, win),
        onSilentDropRetry: () =>
          submitPromptWithAutoAttach(
            adapter,
            cmd.prompt_text,
            `tool_results_turn${cmd.turn_index}_retry.txt`,
            followupShortDirective,
            win
          ),
        silentDropDetectMs: followupProvider === "gemini" ? undefined : 60_000,
        getDiag: () => describeSubmitBtn(adapter),
        abortSignal,
        win,
        netTap: followupProvider === "gemini" ? netTap : undefined,
        MutationObserverCtor: win.MutationObserver,
      });
      const attemptElapsedMs = Date.now() - attemptStartedAt;
      const isPureServerGlitch =
        outcome.kind === "alert" &&
        /seem to be encountering an error|something went wrong|an error occurred|encountered an error doing what you asked|gặp lỗi khi thực hiện|đã xảy ra lỗi/i.test(
          outcome.alert.detail
        ) &&
        !/having a hard time fulfilling/i.test(outcome.alert.detail);
      const maxHealWindowMs = isPureServerGlitch ? 150_000 : 45_000;
      if (
        healAttempt >= 1 ||
        abortSignal.aborted ||
        !isFollowupSelfHealable(outcome) ||
        attemptElapsedMs >= maxHealWindowMs
      ) {
        break;
      }
      const rejectedText = adapter.getLatestResponseText();
      if (rejectedText.trim().length > 0) {
        curFollowupIgnoreText = rejectedText;
      }
      netTap.reset?.();
      const healDelayMs = outcome.kind === "alert" ? 3_500 : 1_800;
      await new Promise((r) => setTimeout(r, healDelayMs));
      if (abortSignal.aborted) break;
      const regenClicked = Boolean(await adapter.clickRegenerateButton?.());
      if (regenClicked) {
        const waitStart = Date.now();
        while (!adapter.isStreaming() && Date.now() - waitStart < 1_500) {
          await new Promise((r) => setTimeout(r, 120));
        }
        continue;
      }
      if (adapter.isStreaming()) {
        adapter.clickStopButton?.();
        const stopWait = Date.now() + 2_500;
        while (adapter.isStreaming() && Date.now() < stopWait) {
          await new Promise((r) => setTimeout(r, 120));
        }
      }
      const healNudge = `[SELF-HEAL RETRY]\nPlease answer directly using the tool results already provided above and wrap your final response inside <blindbox_out job_id="${cmd.job_id}" nonce="${cmd.delimiter_nonce}">...</blindbox_out>.`;
      await injectAndSubmitPrompt(adapter, healNudge, win);
      await new Promise((r) => setTimeout(r, 600));
      const inpCheckF = adapter.getInputElement();
      const stuckAfterHealF = inpCheckF
        ? ((inpCheckF as HTMLTextAreaElement).value ?? inpCheckF.textContent ?? "").trim().length
        : 0;
      if (stuckAfterHealF > 20) {
        retrySubmitClick(adapter, win);
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  } finally {
    netTap.dispose();
  }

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
  const followupMeta = resolveExecutedMeta(adapter, win, cmd.selected_model);
  if (outcome.result.kind === "request") {
    const checksum = await computeSha256Hex(outcome.result.requestXml);
    return {
      ok: true,
      artifact: outcome.result.requestXml,
      summary: "",
      checksum_sha256: checksum,
      result_kind: "request",
      ...followupMeta,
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
      ...followupMeta,
    };
  }
  const checksum = await computeSha256Hex(outcome.result.artifact);
  return {
    ok: true,
    artifact: outcome.result.artifact,
    summary: outcome.result.summary,
    checksum_sha256: checksum,
    result_kind: "artifact",
    ...followupMeta,
  };
}

const orbitContentGlobal = globalThis as unknown as {
  __orbitContentListenerRegistered?: boolean;
};

if (
  typeof chrome !== "undefined" &&
  chrome.runtime?.onMessage &&
  !orbitContentGlobal.__orbitContentListenerRegistered
) {
  orbitContentGlobal.__orbitContentListenerRegistered = true;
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
      const dismissAdapter = new DefaultDomAdapter(
        document,
        compileSelectorProfile(activeSelectorConfig)
      );
      dismissAdapter.tryDismissOnboardingOrConsentDialog();
      const quota = detectQuotaFromDocument(document, activeSelectorConfig);
      if (quota.active_model) {
        const lowerModel = quota.active_model.toLowerCase();
        const curTier = resolveSemanticTier(quota.active_model);
        if (curTier === "pro" || curTier === "fast") {
          if (
            lastVerifiedEffort &&
            lastVerifiedEffort.baseKind === curTier &&
            !/(low|medium|high|thấp|trung bình|\bcao\b)/i.test(lowerModel)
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

    if (message?.type === "MARK_WORKER_WINDOW") {
      enableDedicatedWorkerTitleTag();
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type === "UPDATE_SELECTORS" && message.selectors) {
      activeSelectorConfig = mergeSelectorConfigs(
        DEFAULT_EXTERNAL_SELECTORS,
        message.selectors as ExternalSelectorConfig
      );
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
      if (adapter.isStreaming()) {
        adapter.clickStopButton();
      }
      const clicked = adapter.clickNewChat();
      if (!clicked) {
        sendResponse({ ok: false });
        return false;
      }
      setTimeout(() => {
        const stillHasResp =
          document.querySelectorAll("model-response, message-content, user-query, div.query-text").length > 0 ||
          adapter.isStreaming() ||
          adapter.getLatestResponseText().trim().length > 0;
        sendResponse({ ok: !stillHasResp });
      }, 280);
      return true;
    }

    if (message?.type === "ENSURE_CLEAN_NEW_CHAT") {
      const adapter = new DefaultDomAdapter(
        document,
        compileSelectorProfile(activeSelectorConfig)
      );
      const hasExistingDom =
        document.querySelectorAll("model-response, message-content, user-query, div.query-text").length > 0 ||
        adapter.isStreaming() ||
        adapter.getLatestResponseText().trim().length > 0;
      const isConvUrl = /\/app\/[a-zA-Z0-9_-]{4,}|\/chat\/[a-zA-Z0-9_-]{4,}|\/a\/chat\/s\/[a-zA-Z0-9_-]{4,}/.test(
        window.location?.href || ""
      );
      if (!hasExistingDom && !isConvUrl) {
        sendResponse({ ok: true, clean: true });
        return false;
      }
      if (adapter.isStreaming()) {
        adapter.clickStopButton();
      }
      const clicked = adapter.clickNewChat();
      if (!clicked) {
        sendResponse({ ok: false, clean: false });
        return false;
      }
      setTimeout(() => {
        const stillDirty =
          document.querySelectorAll("model-response, message-content, user-query, div.query-text").length > 0 ||
          adapter.isStreaming() ||
          adapter.getLatestResponseText().trim().length > 0 ||
          /\/app\/[a-zA-Z0-9_-]{4,}|\/chat\/[a-zA-Z0-9_-]{4,}|\/a\/chat\/s\/[a-zA-Z0-9_-]{4,}/.test(
            window.location?.href || ""
          );
        sendResponse({ ok: !stillDirty, clean: !stillDirty });
      }, 350);
      return true;
    }

    if (message?.type === "CANCEL_ACTIVE_JOB") {
      if (activeJobAbort) {
        activeJobAbort.aborted = true;
        activeJobAbort = null;
      }
      try {
        const adapter = new DefaultDomAdapter(
          document,
          compileSelectorProfile(activeSelectorConfig)
        );
        if (adapter.isStreaming()) {
          adapter.clickStopButton();
        }
      } catch {
        // ignore stop error on cancel
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type === "DISCOVER_MODELS") {
      const adapter = new DefaultDomAdapter(
        document,
        compileSelectorProfile(activeSelectorConfig)
      );
      void (async () => {
        if (adapter.tryDismissOnboardingOrConsentDialog()) {
          await new Promise((r) => setTimeout(r, 250));
        }
        const openMenu = message.open_menu !== false;
        const models = await adapter.discoverAvailableModels(openMenu);
        const active_model = adapter.getActiveModelName();
        sendResponse({ ok: models.length > 0, models, active_model });
      })();
      return true;
    }

    if (message?.type === "SET_MODEL" && typeof message.model === "string") {
      // v3.7.7: Never allow an asynchronous background SET_MODEL sync to race against an active
      // EXECUTE_JOB and silently flip a Neon tab back to Heli right before prompt submission!
      if (jobExecutionActive || activeJobAbort !== null) {
        sendResponse({ ok: false, skipped_busy: true, diag: "skipped_busy_job" });
        return true;
      }
      const adapter = new DefaultDomAdapter(
        document,
        compileSelectorProfile(activeSelectorConfig)
      );
      const targetMode =
        message.gemini_mode === "task" || message.gemini_mode === "chat"
          ? (message.gemini_mode as "chat" | "task")
          : null;
      void (async () => {
        if (adapter.tryDismissOnboardingOrConsentDialog()) {
          await new Promise((r) => setTimeout(r, 350));
        }
        if (targetMode) {
          await adapter.selectSessionMode(targetMode);
        }
        const res = await adapter.selectModelDetailed(message.model);
        if (res.verified_effort) {
          const bk = resolveSemanticTier(message.model);
          lastVerifiedEffort = { baseKind: bk, effort: res.verified_effort };
        } else {
          const bk = resolveSemanticTier(message.model);
          if (res.downgraded_to_auto || (bk !== "pro" && bk !== "fast")) {
            lastVerifiedEffort = null;
          }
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
