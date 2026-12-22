import {
  DispatchJobCommand,
  DomHealthReport,
  FollowupPromptCommand,
  JobResultKind,
  RecycleMode,
} from "../shared/protocol";
import { buildWorkerPrompt } from "../shared/delimiter";
import { formatContextFilesForPrompt, hasBinaryMediaPayloads } from "../content/injector";
import { NativeClient } from "./nativeClient";
import { ZeroDomClient } from "./zeroDomClient";
import { detectProviderFromUrl, getProviderSpec, ProviderId } from "../shared/provider";

export interface TabLike {
  id?: number;
  windowId?: number;
  status?: string;
  url?: string;
  pendingUrl?: string;
  active?: boolean;
}

export interface TabsApiLike {
  get(tabId: number): Promise<TabLike>;
  create(props: { url: string; active?: boolean }): Promise<TabLike>;
  update(tabId: number, props: { url?: string; active?: boolean }): Promise<TabLike>;
  reload(tabId: number): Promise<void>;
  discard(tabId: number): Promise<unknown>;
  remove?(tabId: number): Promise<void>;
  sendMessage(tabId: number, message: unknown): Promise<unknown>;
  query?(queryInfo: { url?: string }): Promise<TabLike[]>;
  onUpdated: {
    addListener(cb: (tabId: number, info: { status?: string; url?: string }) => void): void;
    removeListener(cb: (tabId: number, info: { status?: string; url?: string }) => void): void;
  };
}

export interface WindowsApiLike {
  create(props: {
    url: string;
    focused?: boolean;
    width?: number;
    height?: number;
  }): Promise<{ id?: number; tabs?: TabLike[] } | undefined>;
  update?(
    windowId: number,
    updateInfo: { focused?: boolean; state?: string }
  ): Promise<unknown>;
  remove?(windowId: number): Promise<void>;
}

function expectedOriginOf(targetUrl: string): string | undefined {
  try {
    const u = new URL(targetUrl);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

export const ORBIT_WORKER_PARK_URL = "data:text/html,%3Ctitle%3E%5BOrbitWorker%5D%3C/title%3E";

function withOrbitWorkerHash(url: string): string {
  const clean = url.trim();
  if (!clean || clean.startsWith("about:") || clean.startsWith("chrome:") || clean.startsWith("data:") || clean.includes("orbit_worker=1")) {
    return clean;
  }
  const idx = clean.indexOf("#");
  if (idx >= 0) {
    const base = clean.slice(0, idx);
    const hash = clean.slice(idx + 1);
    return hash ? `${base}#${hash}&orbit_worker=1` : `${base}#orbit_worker=1`;
  }
  return `${clean}#orbit_worker=1`;
}

export function inferProviderFromModel(selectedModel?: string | null): ProviderId | null {
  const low = (selectedModel ?? "").trim().toLowerCase();
  if (!low) return null;
  if (/\b(claude|sonnet|opus|haiku|fable)\b/.test(low)) return "claude";
  if (/\b(deepseek|r1|v3|deepthink)\b/.test(low)) return "deepseek";
  if (/\b(helium|heli|hydrogen|neon|carbon|auto|flash|gemini)\b/.test(low)) return "gemini";
  return null;
}

export function resolveProviderTargetUrl(
  selectedModel: string | null | undefined,
  fallbackUrl: string,
  explicitProvider?: string | null
): string {
  const exp = (explicitProvider ?? "").trim().toLowerCase();
  if (exp === "claude" || exp === "deepseek" || exp === "gemini") {
    return getProviderSpec(exp).baseUrl;
  }
  const inferred = inferProviderFromModel(selectedModel);
  if (inferred === "claude" || inferred === "deepseek" || inferred === "gemini") {
    return getProviderSpec(inferred).baseUrl;
  }
  return fallbackUrl || getProviderSpec("gemini").baseUrl;
}

export function loadingLabelForProvider(provider: ProviderId, suffix = "page", sec?: number): string {
  const name =
    provider === "claude"
      ? "Anthropic Claude"
      : provider === "deepseek"
        ? "DeepSeek Chat"
        : "Google Gemini";
  return sec !== undefined ? `Loading ${name} ${suffix}… (${sec}s)` : `Loading ${name} ${suffix}…`;
}

export class TabLifecycleController {
  private workerTabId: number | null = null;
  private workerWindowId: number | null = null;
  private anchorTabId: number | null = null;
  private zeroDomMode = true;
  private activeProvider: ProviderId = "gemini";
  private activeTargetUrl = "https://gemini.google.com/app";
  private activeRequestedModel: string | null = null;
  private readonly zeroDom: ZeroDomClient;

  constructor(
    private readonly client: NativeClient,
    private readonly tabs: TabsApiLike,
    private readonly windows?: WindowsApiLike,
    zeroDom?: ZeroDomClient
  ) {
    this.zeroDom = zeroDom ?? new ZeroDomClient();
  }

  public setZeroDomMode(enabled: boolean): void {
    this.zeroDomMode = enabled;
  }

  private tabOwnedJobs = new Set<string>();

  public isZeroDomMode(): boolean {
    return this.zeroDomMode;
  }

  public recordLearnedModelHeader(modelLabel: string, header: string, endpointUrl?: string): Promise<void> {
    return this.zeroDom.recordLearnedModelHeader(modelLabel, header, endpointUrl);
  }

  public probeQuotaZeroDom() {
    return this.zeroDom.probeQuotaZeroDom();
  }

  public getWorkerTabId(): number | null {
    return this.workerTabId;
  }

  public getAnchorTabId(): number | null {
    return this.anchorTabId;
  }

  private async ensureMainWorldNetTap(tabId: number): Promise<void> {
    try {
      const scripting = (globalThis as unknown as { chrome?: typeof chrome }).chrome?.scripting;
      if (scripting?.executeScript) {
        await scripting.executeScript({
          target: { tabId },
          files: ["dist/netTap.js"],
          world: "MAIN" as chrome.scripting.ExecutionWorld,
        });
      }
    } catch {
      // ignore on non-Gemini / chrome:// URLs or mock test environment
    }
  }

  public adoptOpenTab(tabId: number): void {
    if (this.workerTabId === null) {
      this.workerTabId = tabId;
      void this.ensureMainWorldNetTap(tabId);
      if (this.client.getState() === "HIBERNATED" || this.client.getState() === "OFFLINE") {
        this.client.setState("IDLE", null);
        void this.client.emitHeartbeat();
      }
    }
  }

  public async waitForTabComplete(
    tabId: number,
    expectedOrigin?: string,
    timeoutMs = 180_000,
    jobIdForStatus?: string | null
  ): Promise<void> {
    const matchesUrl = (url?: string): boolean => {
      if (!expectedOrigin) return true;
      const u = url ?? "";
      return u.startsWith(expectedOrigin) || u.includes("accounts.google.com");
    };

    const current = await this.tabs.get(tabId);
    if (current.status === "complete" && matchesUrl(current.url)) {
      return;
    }

    const providerForStatus = expectedOrigin ? detectProviderFromUrl(expectedOrigin) : this.activeProvider;
    if (jobIdForStatus) {
      this.client.sendLoadingStatus(jobIdForStatus, loadingLabelForProvider(providerForStatus, "page"));
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const startedAt = Date.now();
      let lastStatusAt = startedAt;
      let lastHbAt = startedAt;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poller);
        this.tabs.onUpdated.removeListener(listener);
        if (err) reject(err);
        else resolve();
      };

      const timer = setTimeout(() => {
        finish(new Error(`Timed out waiting for tab ${tabId} load`));
      }, timeoutMs);

      // Polling safety net: while waiting on slow networks, emit live "Loading Gemini…" progress
      // and keep heartbeats flowing so neither Daemon nor user mistakes slow page load for a crash!
      const poller = setInterval(() => {
        void (async () => {
          try {
            const now = Date.now();
            if (jobIdForStatus && now - lastStatusAt >= 2_500) {
              lastStatusAt = now;
              const sec = Math.max(1, Math.round((now - startedAt) / 1000));
              this.client.sendLoadingStatus(
                jobIdForStatus,
                loadingLabelForProvider(providerForStatus, "page", sec)
              );
            }
            if (now - lastHbAt >= 9_000) {
              lastHbAt = now;
              void this.client.emitHeartbeat();
            }
            const t = await this.tabs.get(tabId);
            if (t.status === "complete" && matchesUrl(t.url)) {
              finish();
              return;
            }
            if (now - startedAt >= 500 && matchesUrl(t.url)) {
              const health = (await this.tabs
                .sendMessage(tabId, { type: "CHECK_DOM_HEALTH" })
                .catch(() => undefined)) as DomHealthReport | undefined;
              if (health?.ok) {
                finish();
              }
            }
          } catch {
            // ignore transient tabs.get errors while navigating
          }
        })();
      }, 150);

      const listener = (updatedId: number, info: { status?: string; url?: string }) => {
        if (updatedId !== tabId || info.status !== "complete") return;
        if (expectedOrigin) {
          void this.tabs.get(tabId).then((t) => {
            if (matchesUrl(t.url) || matchesUrl(info.url)) {
              finish();
            }
          });
        } else {
          finish();
        }
      };
      this.tabs.onUpdated.addListener(listener);
    });
  }

  private async closeDuplicateWorkerTabs(keepTabId: number, targetOrigin?: string): Promise<void> {
    if (!this.tabs.query || !this.tabs.remove) return;
    // CRITICAL SAFETY RULE: NEVER touch or close tabs in the user's normal Chrome windows!
    // Only clean up extra tabs inside OrbitAgents' own dedicated workerWindowId.
    if (this.workerWindowId === null) return;
    try {
      const allTabs = await this.tabs.query({});
      for (const t of allTabs) {
        if (typeof t.id !== "number" || t.id === keepTabId) continue;
        if (t.windowId !== this.workerWindowId) continue;
        const u = (t.url || t.pendingUrl || "").toLowerCase();
        if (u.includes("/usage") || u.includes("claude.ai") || u.includes("deepseek.com") || u.includes("setup-guide")) {
          continue;
        }
        const isDuplicate =
          u === "" ||
          u === "about:blank" ||
          u.startsWith("chrome://newtab") ||
          (targetOrigin ? u.startsWith(targetOrigin.toLowerCase()) : false) ||
          u.includes("gemini.google.com");
        if (isDuplicate) {
          if (this.anchorTabId === t.id) this.anchorTabId = null;
          try {
            await this.tabs.remove(t.id);
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore query failure in mock environments
    }
  }

  public async wakeTab(targetUrl: string, preserveBusyJobId: string | null = null): Promise<void> {
    if (!preserveBusyJobId) {
      this.client.setState("WAKING");
    }
    if (targetUrl && !targetUrl.startsWith("about:") && !targetUrl.startsWith("data:")) {
      this.activeTargetUrl = targetUrl;
      this.activeProvider = detectProviderFromUrl(targetUrl);
    }

    const workerUrl = withOrbitWorkerHash(targetUrl);
    try {
      const origin = expectedOriginOf(workerUrl);
      if (this.workerTabId !== null) {
        try {
          await this.tabs.update(this.workerTabId, { url: workerUrl, active: true });
        } catch {
          this.workerTabId = null;
          this.workerWindowId = null;
        }
      }

      if (this.workerTabId === null) {
        // Isolate background automation in its own Chrome window whenever `windows.create` is available
        // so Setup windows & user's personal Gemini/Claude/DeepSeek Chrome windows are NEVER touched!
        if (this.windows) {
          const win = await this.windows.create({
            url: workerUrl,
            focused: false,
            width: 1280,
            height: 720,
          });
          this.workerWindowId = typeof win?.id === "number" ? win.id : null;
          this.workerTabId = win?.tabs?.[0]?.id ?? null;
        } else {
          if (this.tabs.query) {
            try {
              const allTabs = await this.tabs.query({});
              const reusable =
                allTabs.find((t) => {
                  const u = t.url || t.pendingUrl || "";
                  return typeof t.id === "number" && origin && u.startsWith(origin) && !u.includes("/usage");
                }) ??
                allTabs.find((t) => {
                  const u = (t.url || t.pendingUrl || "").toLowerCase();
                  return typeof t.id === "number" && (u === "about:blank" || u.startsWith("chrome://newtab") || u === "");
                });
              if (reusable && typeof reusable.id === "number") {
                this.workerTabId = reusable.id;
                this.workerWindowId = typeof reusable.windowId === "number" ? reusable.windowId : null;
                const curU = reusable.url || reusable.pendingUrl || "";
                if (!origin || !curU.startsWith(origin)) {
                  await this.tabs.update(this.workerTabId, { url: workerUrl, active: true });
                }
              }
            } catch {
              // fall through to tabs.create
            }
          }
          if (this.workerTabId === null) {
            const created = await this.tabs.create({ url: workerUrl, active: true });
            this.workerTabId = created.id ?? null;
            this.workerWindowId = typeof created.windowId === "number" ? created.windowId : null;
          }
        }
      }

      if (this.workerTabId !== null) {
        await this.closeDuplicateWorkerTabs(this.workerTabId, origin);
        await this.waitForTabComplete(this.workerTabId, origin, 180_000, preserveBusyJobId);

        const loaded = await this.tabs.get(this.workerTabId);
        if (typeof loaded.windowId === "number") {
          this.workerWindowId = loaded.windowId;
        }
        if (this.anchorTabId !== null && this.anchorTabId !== this.workerTabId && this.tabs.remove) {
          const aid = this.anchorTabId;
          this.anchorTabId = null;
          try {
            await this.tabs.remove(aid);
          } catch {
            // ignore
          }
        }
        try {
          await this.tabs.update(this.workerTabId, { active: true });
        } catch {
          // ignore non-critical tab activation error
        }
        void this.tabs.sendMessage(this.workerTabId, { type: "MARK_WORKER_WINDOW" }).catch(() => {});

        if ((loaded.url ?? "").includes("accounts.google.com")) {
          const slotId = this.client.getSlotId();
          this.client.setState("QUARANTINED", null);
          if (slotId) {
            this.client.send({
              type: "SLOT_ALERT",
              slot_id: slotId,
              job_id: preserveBusyJobId,
              reason: "SESSION_EXPIRED",
              detail: "Google login required on worker profile",
            });
          }
          return;
        }

        // Wait for SPA (Angular/React composer) hydration (up to 180s on slow networks)
        const hydrated = await this.waitForDomHydration(180_000, preserveBusyJobId);

        if (preserveBusyJobId) {
          this.client.setState("BUSY", preserveBusyJobId);
        } else {
          this.client.setState("IDLE", null);
          await this.client.emitHeartbeat();
          if (!hydrated) {
            await this.runDomHealthCheck();
          }
        }
      }
    } catch (err) {
      const slotId = this.client.getSlotId();
      this.client.setState("HIBERNATED", null);
      if (slotId) {
        this.client.send({
          type: "SLOT_ALERT",
          slot_id: slotId,
          job_id: preserveBusyJobId,
          reason: "DOM_ERROR",
          detail: `WAKE_TAB failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  private async waitForDomHydration(
    maxWaitMs: number,
    jobIdForStatus?: string | null
  ): Promise<boolean> {
    if (this.workerTabId === null) return false;
    const startedAt = Date.now();
    const deadline = startedAt + maxWaitMs;
    let lastStatusAt = 0;
    let lastHbAt = startedAt;
    let injectedContent = false;
    let reloadedOnce = false;

    while (Date.now() < deadline) {
      if (this.workerTabId === null) return false;
      const now = Date.now();
      try {
        const report = (await this.tabs.sendMessage(this.workerTabId, {
          type: "CHECK_DOM_HEALTH",
        })) as DomHealthReport | undefined;
        if (report?.ok) {
          return true;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Once the tab finishes loading, inject content.js if it wasn't mounted yet
        if (!injectedContent && msg.includes("Receiving end does not exist")) {
          try {
            const tab = await this.tabs.get(this.workerTabId);
            const scripting = (globalThis as unknown as { chrome?: typeof chrome }).chrome?.scripting;
            if (tab.status === "complete" && scripting?.executeScript) {
              injectedContent = true;
              await scripting.executeScript({
                target: { tabId: this.workerTabId },
                files: ["dist/content.js"],
              });
            }
          } catch {
            // ignore while navigating
          }
        }
      }

      if (jobIdForStatus && now - lastStatusAt >= 2_500) {
        lastStatusAt = now;
        const sec = Math.max(1, Math.round((now - startedAt) / 1000));
        this.client.sendLoadingStatus(
          jobIdForStatus,
          loadingLabelForProvider(this.activeProvider, "UI", sec)
        );
      }
      if (now - lastHbAt >= 9_000) {
        lastHbAt = now;
        void this.client.emitHeartbeat();
      }
      // If stuck blank > 45s on a weak network, auto-reload once before giving up
      if (!reloadedOnce && maxWaitMs >= 60_000 && now - startedAt >= 45_000) {
        reloadedOnce = true;
        injectedContent = false;
        if (jobIdForStatus) {
          this.client.sendLoadingStatus(jobIdForStatus, "Reloading slow Gemini tab…");
        }
        try {
          await this.tabs.reload(this.workerTabId);
          await this.waitForTabComplete(this.workerTabId, "https://gemini.google.com", 45_000, jobIdForStatus);
        } catch {
          // continue polling until overall deadline
        }
      }

      await new Promise((r) => setTimeout(r, 180));
    }
    return false;
  }

  public async runDomHealthCheck(): Promise<DomHealthReport | null> {
    if (this.workerTabId === null) return null;
    try {
      const report = (await this.tabs.sendMessage(this.workerTabId, {
        type: "CHECK_DOM_HEALTH",
      })) as DomHealthReport | undefined;
      if (report && !report.ok) {
        const slotId = this.client.getSlotId();
        if (slotId) {
          this.client.send({
            type: "SLOT_ALERT",
            slot_id: slotId,
            job_id: this.client.getActiveJobId(),
            reason: "DOM_ERROR",
            detail: `DOM health check failed; missing anchors: ${report.missing_anchors.join(", ")}`,
          });
        }
      }
      return report ?? null;
    } catch {
      return null;
    }
  }

  public async hibernateTab(): Promise<void> {
    this.zeroDom.abortActive();
    this.zeroDom.clearConversation();
    if (this.workerTabId !== null) {
      const oldTabId = this.workerTabId;
      try {
        // Strictly keep ONLY 1 tab per worker window AND park on [OrbitWorker] title page
        // so Win32 hide_sweep ALWAYS recognizes & hides it (never leaving "about:blank" visible!).
        if (this.tabs.remove) {
          const parkOpts: { url: string; active?: boolean; windowId?: number } = {
            url: ORBIT_WORKER_PARK_URL,
            active: false,
          };
          if (this.workerWindowId !== null) parkOpts.windowId = this.workerWindowId;
          const parked = await this.tabs.create(parkOpts);
          this.workerTabId = parked.id ?? null;
          if (this.workerTabId !== null && this.workerTabId !== oldTabId) {
            await this.tabs.remove(oldTabId);
          }
        } else {
          await this.tabs.update(oldTabId, { url: ORBIT_WORKER_PARK_URL });
        }
        if (this.workerTabId !== null) {
          await this.closeDuplicateWorkerTabs(this.workerTabId, "https://gemini.google.com");
        }
      } catch {
        this.workerTabId = null;
      }
    }
    if (this.anchorTabId !== null && this.tabs.remove) {
      const aid = this.anchorTabId;
      this.anchorTabId = null;
      try {
        await this.tabs.remove(aid);
      } catch {
        // ignore
      }
    }
    this.client.setState("HIBERNATED", null);
  }

  public async recycleTab(mode: RecycleMode): Promise<void> {
    this.zeroDom.abortActive();
    this.zeroDom.clearConversation();
    if (this.workerTabId === null) {
      this.client.setState("IDLE", null);
      await this.client.emitHeartbeat();
      return;
    }
    this.client.setState("RECYCLING", null);
    if (this.zeroDomMode) {
      // Eco RAM: destroy the old Gemini renderer tab (bypassing Chrome's ~350 MB BFCache)
      // while keeping 1 tiny [OrbitWorker] anchor tab (~0 MB) so the worker window stays hidden!
      const oldTabId = this.workerTabId;
      try {
        if (this.tabs.remove) {
          const parkOpts: { url: string; active?: boolean; windowId?: number } = {
            url: ORBIT_WORKER_PARK_URL,
            active: false,
          };
          if (this.workerWindowId !== null) parkOpts.windowId = this.workerWindowId;
          const parked = await this.tabs.create(parkOpts);
          this.workerTabId = parked.id ?? null;
          if (this.workerTabId !== null && this.workerTabId !== oldTabId) {
            await this.tabs.remove(oldTabId);
          }
        } else {
          await this.tabs.update(oldTabId, { url: ORBIT_WORKER_PARK_URL });
        }
      } catch {
        this.workerTabId = null;
      }
      this.client.setState("IDLE", null);
      await this.client.emitHeartbeat();
      return;
    }
    if (mode === "reload") {
      await this.tabs.reload(this.workerTabId);
      await this.waitForTabComplete(this.workerTabId);
    } else {
      try {
        await this.tabs.sendMessage(this.workerTabId, { type: "RECYCLE_NEW_CHAT" });
      } catch {
        await this.tabs.reload(this.workerTabId);
        await this.waitForTabComplete(this.workerTabId);
      }
    }
    this.client.setState("IDLE", null);
    await this.client.emitHeartbeat();
  }

  public async cancelJob(jobId: string): Promise<void> {
    if (this.client.getActiveJobId() !== jobId) {
      return;
    }
    this.zeroDom.abortActive();
    if (this.workerTabId !== null) {
      try {
        await this.tabs.sendMessage(this.workerTabId, {
          type: "CANCEL_ACTIVE_JOB",
          job_id: jobId,
        });
      } catch {
        // ignore if content script absent
      }
    }
    this.client.setState("IDLE", null);
    await this.client.emitHeartbeat();
  }

  public async closeSetupWindow(): Promise<void> {
    // Strictly close ONLY OrbitAgents' own dedicated worker window/tab;
    // NEVER scan global Chrome tabs or close the user's personal / Setup Chrome windows!
    const wid = this.workerWindowId;
    const tid = this.workerTabId;
    this.workerTabId = null;
    this.workerWindowId = null;
    this.anchorTabId = null;
    this.client.setState("HIBERNATED", null);
    if (wid !== null && this.windows?.remove) {
      try {
        await this.windows.remove(wid);
        return;
      } catch {
        // fall through
      }
    }
    if (tid !== null) {
      if (this.tabs.remove) {
        try {
          await this.tabs.remove(tid);
        } catch {
          // ignore
        }
      }
    }
  }

  public async dispatchJob(cmd: DispatchJobCommand): Promise<void> {
    this.zeroDom.abortActive();
    this.client.setState("BUSY", cmd.job_id);
    // Fresh job dispatch always starts a clean Zero-DOM conversation (follow-up turns use sendFollowupPrompt)
    this.zeroDom.clearConversation();

    const effectiveTargetUrl = resolveProviderTargetUrl(cmd.selected_model, cmd.target_url);
    const effectiveProvider =
      inferProviderFromModel(cmd.selected_model) ?? detectProviderFromUrl(effectiveTargetUrl);
    const isGeminiProvider = effectiveProvider === "gemini";
    this.activeProvider = effectiveProvider;
    this.activeTargetUrl = effectiveTargetUrl;
    this.activeRequestedModel = cmd.selected_model ?? null;

    // Zero-DOM Fast Lane: execute Gemini text turns via authenticated Chrome fetch() (~0 MB Renderer RAM).
    // Automatically skips to isolated Worker Tab for binary/media upload, Task mode, or Claude/DeepSeek DOM providers!
    const useZeroDom =
      isGeminiProvider &&
      (cmd.zero_dom_mode ?? this.zeroDomMode) &&
      cmd.gemini_mode !== "task" &&
      !hasBinaryMediaPayloads(cmd.context_payloads);

    let triedZeroDom = false;
    if (useZeroDom && (await this.zeroDom.canHandleModel(cmd.selected_model, cmd.model_header_hint))) {
      triedZeroDom = true;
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
      const isDeepThinking = /\b(neon|pro|ultra|high|max|extended|r1|opus)\b/i.test(
        cmd.selected_model || ""
      );
      const zTimeoutMs = isDeepThinking ? 720_000 : 180_000;
      const zStart = Date.now();
      let zRes = await this.zeroDom.executePrompt({
        jobId: cmd.job_id,
        promptText: wrappedPrompt,
        delimiterNonce: cmd.delimiter_nonce,
        requestedModel: cmd.selected_model,
        modelHeaderHint: cmd.model_header_hint,
        modelEndpointHint: cmd.model_endpoint_hint,
        timeoutMs: zTimeoutMs,
        onStatus: (label) => this.client.sendLoadingStatus(cmd.job_id, label),
        onStream: (preview, thinkingChars, totalChars, thinkingText, thinkingSec) => {
          this.client.sendStreamProgress(
            cmd.job_id,
            preview,
            thinkingChars,
            totalChars,
            thinkingText,
            thinkingSec
          );
        },
      });
      if (this.client.getActiveJobId() !== cmd.job_id || (!zRes.ok && zRes.error_code === "JOB_CANCELLED")) {
        return;
      }
      // v3.7.1 Zero-DOM Fast Self-Heal on Turn 0:
      // If Gemini returned an explicit transient error or quick empty response, cool off 2.5s,
      // refresh SNlM0e tokens + fresh UUIDv4, and retry ONCE on Zero-DOM before ever touching a Chrome tab!
      if (
        !zRes.ok &&
        (zRes.error_code === "GEMINI_TRANSIENT_ERROR" ||
          (zRes.error_code === "ZERO_DOM_EMPTY" && Date.now() - zStart < 45_000))
      ) {
        this.client.sendLoadingStatus(
          cmd.job_id,
          "⚡ Zero-DOM hiccup — refreshing token & retrying…"
        );
        await new Promise((r) => setTimeout(r, 2500));
        if (this.client.getActiveJobId() !== cmd.job_id) return;
        zRes = await this.zeroDom.executePrompt({
          jobId: cmd.job_id,
          promptText: wrappedPrompt,
          delimiterNonce: cmd.delimiter_nonce,
          requestedModel: cmd.selected_model,
          forceRefreshTokens: true,
          modelHeaderHint: cmd.model_header_hint,
          modelEndpointHint: cmd.model_endpoint_hint,
          timeoutMs: zTimeoutMs,
          onStatus: (label) => this.client.sendLoadingStatus(cmd.job_id, label),
          onStream: (preview, thinkingChars, totalChars, thinkingText, thinkingSec) => {
            this.client.sendStreamProgress(
              cmd.job_id,
              preview,
              thinkingChars,
              totalChars,
              thinkingText,
              thinkingSec
            );
          },
        });
        if (this.client.getActiveJobId() !== cmd.job_id || (!zRes.ok && zRes.error_code === "JOB_CANCELLED")) {
          return;
        }
        // v3.7.1: If BOTH Zero-DOM attempts (with fresh SNlM0e & fresh UUID) got explicit
        // GEMINI_TRANSIENT_ERROR on this Google account, do NOT open a Chrome tab on the exact
        // same overloaded account to stall another 210s — report SLOT_ALERT cleanly!
        if (!zRes.ok && zRes.error_code === "GEMINI_TRANSIENT_ERROR") {
          this.client.setState("HIBERNATED", null);
          this.client.send({
            type: "SLOT_ALERT",
            slot_id: cmd.slot_id,
            job_id: cmd.job_id,
            reason: "DOM_ERROR",
            detail: `Zero-DOM transient error persisted after token refresh retry: ${zRes.detail}`,
          });
          return;
        }
      }
      if (zRes.ok) {
        await this.client.sendJobResult(
          cmd.job_id,
          zRes.artifact,
          zRes.summary,
          zRes.checksum_sha256,
          zRes.result_kind,
          {
            executed_provider: "gemini",
            executed_model: zRes.executed_model ?? cmd.selected_model ?? undefined,
            executed_lane: "zero_dom",
          }
        );
        this.client.setState("IDLE", null);
        void this.client.emitHeartbeat();
        return;
      }
      if (!zRes.fallbackToTab) {
        this.client.send({
          type: "JOB_RESULT",
          slot_id: cmd.slot_id,
          job_id: cmd.job_id,
          status: "error",
          output_path: null,
          summary_path: null,
          checksum_sha256: null,
          error_code: zRes.error_code,
        });
        this.client.setState("IDLE", null);
        void this.client.emitHeartbeat();
        return;
      }
      this.client.sendLoadingStatus(
        cmd.job_id,
        `${loadingLabelForProvider(effectiveProvider, "tab").replace(/…$/, "")} (fallback: ${zRes.error_code})…`
      );
    }

    this.zeroDom.clearConversation(cmd.job_id);
    this.tabOwnedJobs.add(cmd.job_id);
    const routedUrl = withOrbitWorkerHash(effectiveTargetUrl);
    const targetOrigin = expectedOriginOf(routedUrl);
    if (this.workerTabId === null) {
      await this.wakeTab(routedUrl, cmd.job_id);
    } else {
      await this.closeDuplicateWorkerTabs(this.workerTabId, targetOrigin);
      try {
        const curTab = await this.tabs.get(this.workerTabId);
        const curUrl = curTab?.url || curTab?.pendingUrl || "";
        // If existing tab is blank or not yet on target provider, navigate & wait for full page load!
        if (!targetOrigin || !curUrl.startsWith(targetOrigin)) {
          this.client.sendLoadingStatus(cmd.job_id, loadingLabelForProvider(effectiveProvider, "page"));
          await this.tabs.update(this.workerTabId, { url: routedUrl, active: true });
          await this.waitForTabComplete(this.workerTabId, targetOrigin, 180_000, cmd.job_id);
        } else if (curTab.status !== "complete") {
          // Slow network: tab is STILL spinning — wait cleanly instead of failing!
          await this.waitForTabComplete(this.workerTabId, targetOrigin, 180_000, cmd.job_id);
        } else if (/\/app\/[a-zA-Z0-9_-]{4,}|\/chat\/[a-zA-Z0-9_-]{4,}|\/a\/chat\/s\/[a-zA-Z0-9_-]{4,}/.test(curUrl)) {
          const oldConvRe = /\/app\/[a-zA-Z0-9_-]{4,}|\/chat\/[a-zA-Z0-9_-]{4,}|\/a\/chat\/s\/[a-zA-Z0-9_-]{4,}/;
          await this.tabs.sendMessage(this.workerTabId, { type: "RECYCLE_NEW_CHAT" }).catch(() => {});
          let stillOld = true;
          const resetDeadline = Date.now() + 800;
          while (Date.now() < resetDeadline) {
            await new Promise((r) => setTimeout(r, 150));
            try {
              const tCheck = await this.tabs.get(this.workerTabId);
              const uCheck = tCheck?.url || tCheck?.pendingUrl || "";
              if (!oldConvRe.test(uCheck)) {
                stillOld = false;
                break;
              }
            } catch {
              break;
            }
          }
          if (stillOld) {
            await this.tabs.update(this.workerTabId, { url: routedUrl, active: true });
            await this.waitForTabComplete(this.workerTabId, targetOrigin, 60_000, cmd.job_id);
          }
        }
        void this.tabs.sendMessage(this.workerTabId, { type: "MARK_WORKER_WINDOW" }).catch(() => {});
      } catch {
        // Fallback: tab may have closed or failed to load — wake fresh isolated worker window
        this.workerTabId = null;
        this.workerWindowId = null;
        await this.wakeTab(routedUrl, cmd.job_id);
      }
    }
    if (this.workerTabId === null) {
      this.client.setState("HIBERNATED", null);
      this.client.send({
        type: "SLOT_ALERT",
        slot_id: cmd.slot_id,
        job_id: cmd.job_id,
        reason: "DOM_ERROR",
        detail: "Failed to allocate worker tab",
      });
      return;
    }

    // Guarantee MAIN-world Zero-Render NetTap is installed on Gemini Chrome tabs
    if (isGeminiProvider) {
      void this.ensureMainWorldNetTap(this.workerTabId);
    }

    // Strict Readiness Gate: NEVER inject/send prompt data until provider composer UI is genuinely mounted (up to 180s)!
    const ready = await this.waitForDomHydration(180_000, cmd.job_id);
    if (!ready) {
      this.client.setState("HIBERNATED", null);
      this.client.send({
        type: "SLOT_ALERT",
        slot_id: cmd.slot_id,
        job_id: cmd.job_id,
        reason: "DOM_ERROR",
        detail: `SLOW_NETWORK_LOAD: Timed out (180s) waiting for ${effectiveProvider} page & composer UI to finish loading`,
      });
      return;
    }

    // Transition status from "Loading ... page" -> "Thinking..." before EXECUTE_JOB
    this.client.sendLoadingStatus(cmd.job_id, `Thinking (${this.activeProvider})…`);

    try {
      let res:
        | {
            ok: true;
            artifact: string;
            summary: string;
            checksum_sha256: string;
            result_kind?: JobResultKind;
            executed_provider?: string;
            executed_model?: string;
            executed_lane?: "zero_dom" | "chrome_tab";
          }
        | {
            ok: false;
            error_code: string;
            detail: string;
            alert_reason?: "NEEDS_HUMAN" | "SESSION_EXPIRED" | "DOM_ERROR" | "RATE_LIMITED";
          };
      try {
        res = (await this.tabs.sendMessage(this.workerTabId, {
          type: "EXECUTE_JOB",
          payload: cmd,
        })) as typeof res;
      } catch (sendErr) {
        const msg = sendErr instanceof Error ? sendErr.message : String(sendErr);
        const scripting = (globalThis as unknown as { chrome?: typeof chrome }).chrome?.scripting;
        if (msg.includes("Receiving end does not exist") && scripting?.executeScript) {
          await scripting.executeScript({
            target: { tabId: this.workerTabId },
            files: ["dist/content.js"],
          });
          await new Promise((r) => setTimeout(r, 400));
          res = (await this.tabs.sendMessage(this.workerTabId, {
            type: "EXECUTE_JOB",
            payload: cmd,
          })) as typeof res;
        } else {
          throw sendErr;
        }
      }

      if (this.client.getActiveJobId() !== cmd.job_id) {
        return;
      }

      if (res.ok) {
        await this.client.sendJobResult(
          cmd.job_id,
          res.artifact,
          res.summary,
          res.checksum_sha256,
          res.result_kind ?? "artifact",
          {
            executed_provider: res.executed_provider ?? effectiveProvider,
            executed_model: res.executed_model ?? cmd.selected_model ?? undefined,
            executed_lane: res.executed_lane ?? "chrome_tab",
          }
        );
        this.client.setState("IDLE", null);
        void this.client.emitHeartbeat();
      } else if (res.alert_reason) {
        // v1.1.3 Same-Slot Zero-DOM Upgrade: if DOM failed with transient DOM_ERROR on Turn 1
        // and we didn't try Zero-DOM yet (e.g. header was just learned/shared), try Zero-DOM
        // directly on this slot before triggering a cross-profile failover!
        if (
          res.alert_reason === "DOM_ERROR" &&
          useZeroDom &&
          !triedZeroDom &&
          (await this.zeroDom.canHandleModel(cmd.selected_model, cmd.model_header_hint))
        ) {
          this.client.sendLoadingStatus(cmd.job_id, "⚡ Upgrading to Zero-DOM after DOM hiccup…");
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
          const isDeepUpgrade = /\b(neon|pro|ultra|high|max|extended|r1|opus)\b/i.test(
            cmd.selected_model || ""
          );
          const zUpgrade = await this.zeroDom.executePrompt({
            jobId: cmd.job_id,
            promptText: wrappedPrompt,
            delimiterNonce: cmd.delimiter_nonce,
            requestedModel: cmd.selected_model,
            modelHeaderHint: cmd.model_header_hint,
            modelEndpointHint: cmd.model_endpoint_hint,
            timeoutMs: isDeepUpgrade ? 720_000 : 180_000,
            onStatus: (label) => this.client.sendLoadingStatus(cmd.job_id, label),
            onStream: (preview, thinkingChars, totalChars, thinkingText, thinkingSec) => {
              this.client.sendStreamProgress(
                cmd.job_id,
                preview,
                thinkingChars,
                totalChars,
                thinkingText,
                thinkingSec
              );
            },
          });
          if (this.client.getActiveJobId() !== cmd.job_id) {
            return;
          }
          if (zUpgrade.ok) {
            await this.client.sendJobResult(
              cmd.job_id,
              zUpgrade.artifact,
              zUpgrade.summary,
              zUpgrade.checksum_sha256,
              zUpgrade.result_kind,
              {
                executed_provider: "gemini",
                executed_model: zUpgrade.executed_model ?? cmd.selected_model ?? undefined,
                executed_lane: "zero_dom",
              }
            );
            this.client.setState("IDLE", null);
            void this.client.emitHeartbeat();
            return;
          }
        }
        const isHardQuarantine =
          res.alert_reason === "NEEDS_HUMAN" || res.alert_reason === "SESSION_EXPIRED";
        this.client.setState(isHardQuarantine ? "QUARANTINED" : "HIBERNATED", null);
        this.client.send({
          type: "SLOT_ALERT",
          slot_id: cmd.slot_id,
          job_id: cmd.job_id,
          reason: res.alert_reason,
          detail: res.detail,
        });
      } else {
        this.client.send({
          type: "JOB_RESULT",
          slot_id: cmd.slot_id,
          job_id: cmd.job_id,
          status: "error",
          output_path: null,
          summary_path: null,
          checksum_sha256: null,
          error_code: res.error_code,
        });
        this.client.setState("IDLE", null);
        void this.client.emitHeartbeat();
      }
    } catch (err) {
      if (this.client.getActiveJobId() !== cmd.job_id) {
        return;
      }
      this.client.setState("HIBERNATED", null);
      this.client.send({
        type: "SLOT_ALERT",
        slot_id: cmd.slot_id,
        job_id: cmd.job_id,
        reason: "DOM_ERROR",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  public async sendFollowupPrompt(cmd: FollowupPromptCommand): Promise<void> {
    this.client.setState("BUSY", cmd.job_id);
    const explicitProv =
      cmd.provider === "gemini" || cmd.provider === "claude" || cmd.provider === "deepseek"
        ? cmd.provider
        : null;
    const followupModel =
      cmd.selected_model ??
      (this.activeProvider === "gemini" ? this.zeroDom.getLastRequestedModel() : this.activeRequestedModel);
    const followupProvider: ProviderId =
      explicitProv ??
      inferProviderFromModel(followupModel) ??
      (cmd.target_url ? detectProviderFromUrl(cmd.target_url) : this.activeProvider);
    const followupTargetUrl = resolveProviderTargetUrl(
      followupModel,
      cmd.target_url ?? this.activeTargetUrl,
      followupProvider
    );
    this.activeProvider = followupProvider;
    this.activeTargetUrl = followupTargetUrl;
    if (cmd.selected_model) {
      this.activeRequestedModel = cmd.selected_model;
    }
    const isGeminiFollowup = followupProvider === "gemini";
    const hasActiveDomTabOwner =
      this.tabOwnedJobs.has(cmd.job_id) ||
      (this.workerTabId !== null && !this.zeroDom.hasConversation(cmd.job_id));

    // v3.4.1 Strict Provider & Lane Isolation: ONLY use Zero-DOM when the follow-up is genuinely Gemini
    // AND this job is not already owned by a live Chrome Tab!
    const canZeroDomFollowup =
      isGeminiFollowup &&
      !hasBinaryMediaPayloads(cmd.context_payloads) &&
      !hasActiveDomTabOwner &&
      (this.zeroDom.hasConversation(cmd.job_id) ||
        (this.zeroDomMode &&
          cmd.turn_index === 1 &&
          (await this.zeroDom.canHandleModel(followupModel))));
    if (canZeroDomFollowup) {
      const isDeepFollowup = /\b(neon|pro|ultra|high|max|extended|r1|opus)\b/i.test(
        (followupModel ?? this.zeroDom.getLastRequestedModel()) || ""
      );
      const zFollowTimeoutMs = isDeepFollowup ? 720_000 : 180_000;
      const zStart = Date.now();
      let zRes = await this.zeroDom.executePrompt({
        jobId: cmd.job_id,
        promptText: cmd.prompt_text,
        delimiterNonce: cmd.delimiter_nonce,
        requestedModel: followupModel ?? this.zeroDom.getLastRequestedModel(),
        preferLowEffort: Boolean(cmd.adaptive_low_effort),
        timeoutMs: zFollowTimeoutMs,
        onStatus: (label) => this.client.sendLoadingStatus(cmd.job_id, label),
        onStream: (preview, thinkingChars, totalChars, thinkingText, thinkingSec) => {
          this.client.sendStreamProgress(
            cmd.job_id,
            preview,
            thinkingChars,
            totalChars,
            thinkingText,
            thinkingSec
          );
        },
      });
      const zElapsedMs = Date.now() - zStart;
      if (this.client.getActiveJobId() !== cmd.job_id || (!zRes.ok && zRes.error_code === "JOB_CANCELLED")) {
        return;
      }
      // v1.1.2 / v3.6.5 Self-Healing Turn-2+ Recovery:
      // 1) Always try Zero-Quota [cid] reload first (~2s, 0 quota) to see if server finished!
      // 2) Only run a second blind Zero-DOM retry if attempt 1 failed quickly (< 60s, e.g. expired SNlM0e token);
      //    if attempt 1 already waited >= 60s (long thinking timeout), fall through immediately instead of burning another 95s!
      if (
        !zRes.ok &&
        (zRes.error_code === "ZERO_DOM_EMPTY" ||
          zRes.error_code === "ZERO_DOM_STREAM_ERROR" ||
          zRes.error_code === "ZERO_DOM_FETCH_ERROR" ||
          zRes.error_code === "GEMINI_TRANSIENT_ERROR")
      ) {
        this.client.sendLoadingStatus(cmd.job_id, "⚡ Reloading conversation [cid] (0 quota)…");
        const recovered = await this.zeroDom.recoverCompletedResponseFromCid(
          cmd.job_id,
          cmd.delimiter_nonce
        );
        if (recovered && recovered.ok) {
          zRes = recovered;
        } else if (zElapsedMs < 60_000) {
          this.client.sendLoadingStatus(cmd.job_id, "⚡ Refreshing Gemini session & retrying turn…");
          zRes = await this.zeroDom.executePrompt({
            jobId: cmd.job_id,
            promptText: cmd.prompt_text,
            delimiterNonce: cmd.delimiter_nonce,
            requestedModel: followupModel ?? this.zeroDom.getLastRequestedModel(),
            preferLowEffort: Boolean(cmd.adaptive_low_effort),
            forceRefreshTokens: true,
            timeoutMs: zFollowTimeoutMs,
            onStatus: (label) => this.client.sendLoadingStatus(cmd.job_id, label),
            onStream: (preview, thinkingChars, totalChars, thinkingText, thinkingSec) => {
              this.client.sendStreamProgress(
                cmd.job_id,
                preview,
                thinkingChars,
                totalChars,
                thinkingText,
                thinkingSec
              );
            },
          });
        }
        if (this.client.getActiveJobId() !== cmd.job_id || (!zRes.ok && zRes.error_code === "JOB_CANCELLED")) {
          return;
        }
        // v3.7.1: If BOTH Zero-DOM attempts (with fresh SNlM0e & fresh UUID) got explicit
        // GEMINI_TRANSIENT_ERROR on this Google account, do NOT open a Chrome tab on the exact
        // same overloaded account to stall another 210s — report SLOT_ALERT cleanly!
        if (!zRes.ok && zRes.error_code === "GEMINI_TRANSIENT_ERROR") {
          this.client.setState("HIBERNATED", null);
          this.client.send({
            type: "SLOT_ALERT",
            slot_id: cmd.slot_id,
            job_id: cmd.job_id,
            reason: "DOM_ERROR",
            detail: `Zero-DOM transient error persisted after token refresh retry: ${zRes.detail}`,
          });
          return;
        }
      }
      if (zRes.ok) {
        await this.client.sendJobResult(
          cmd.job_id,
          zRes.artifact,
          zRes.summary,
          zRes.checksum_sha256,
          zRes.result_kind,
          {
            executed_provider: "gemini",
            executed_model: zRes.executed_model ?? followupModel ?? undefined,
            executed_lane: "zero_dom",
          }
        );
        this.client.setState("IDLE", null);
        void this.client.emitHeartbeat();
        return;
      }
      if (!zRes.fallbackToTab) {
        this.client.send({
          type: "JOB_RESULT",
          slot_id: cmd.slot_id,
          job_id: cmd.job_id,
          status: "error",
          output_path: null,
          summary_path: null,
          checksum_sha256: null,
          error_code: zRes.error_code,
        });
        this.client.setState("IDLE", null);
        void this.client.emitHeartbeat();
        return;
      }
      const priorCid = this.zeroDom.getConversationCid(cmd.job_id);
      if (isGeminiFollowup && priorCid) {
        const cleanCid = priorCid.replace(/^c_/, "");
        this.activeTargetUrl = `https://gemini.google.com/app/${cleanCid}`;
      }
      this.zeroDom.clearConversation(cmd.job_id);
      this.tabOwnedJobs.add(cmd.job_id);
    }
    const effectiveFollowupUrl =
      isGeminiFollowup && this.activeTargetUrl.includes("/app/")
        ? this.activeTargetUrl
        : followupTargetUrl;
    // If Turn 1 ran via Zero-DOM (so no tab was open yet) or provider/origin changed,
    // wake & hydrate a hidden worker tab on the target provider instead of hardcoding Gemini!
    const followupOrigin = expectedOriginOf(effectiveFollowupUrl);
    let tabReady = false;
    if (this.workerTabId !== null) {
      try {
        const cur = await this.tabs.get(this.workerTabId);
        const curUrl = cur?.url || cur?.pendingUrl || "";
        tabReady = Boolean(followupOrigin && curUrl.startsWith(followupOrigin));
      } catch {
        this.workerTabId = null;
      }
    }
    if (!tabReady) {
      await this.wakeTab(effectiveFollowupUrl, cmd.job_id);
      if (this.workerTabId !== null) {
        if (isGeminiFollowup) {
          void this.ensureMainWorldNetTap(this.workerTabId);
        }
        await this.waitForDomHydration(180_000, cmd.job_id);
      }
    }
    if (this.workerTabId === null) {
      this.client.setState("HIBERNATED", null);
      this.client.send({
        type: "SLOT_ALERT",
        slot_id: cmd.slot_id,
        job_id: cmd.job_id,
        reason: "DOM_ERROR",
        detail: "Worker tab missing for follow-up turn",
      });
      return;
    }

    // Transition status from "Loading ... page" -> "Thinking..." before EXECUTE_JOB
    this.client.sendLoadingStatus(cmd.job_id, `Thinking (${this.activeProvider})…`);

    try {
      let res:
        | {
            ok: true;
            artifact: string;
            summary: string;
            checksum_sha256: string;
            result_kind?: JobResultKind;
            executed_provider?: string;
            executed_model?: string;
            executed_lane?: "zero_dom" | "chrome_tab";
          }
        | {
            ok: false;
            error_code: string;
            detail: string;
            alert_reason?: "NEEDS_HUMAN" | "SESSION_EXPIRED" | "DOM_ERROR" | "RATE_LIMITED";
          };
      res = (await this.tabs.sendMessage(this.workerTabId, {
        type: "EXECUTE_FOLLOWUP",
        payload: cmd,
      })) as typeof res;

      if (this.client.getActiveJobId() !== cmd.job_id) {
        return;
      }

      if (res.ok) {
        await this.client.sendJobResult(
          cmd.job_id,
          res.artifact,
          res.summary,
          res.checksum_sha256,
          res.result_kind ?? "artifact",
          {
            executed_provider: res.executed_provider ?? followupProvider,
            executed_model: res.executed_model ?? followupModel ?? undefined,
            executed_lane: res.executed_lane ?? "chrome_tab",
          }
        );
        this.client.setState("IDLE", null);
        void this.client.emitHeartbeat();
      } else if (res.alert_reason) {
        const isHardQuarantine =
          res.alert_reason === "NEEDS_HUMAN" || res.alert_reason === "SESSION_EXPIRED";
        this.client.setState(isHardQuarantine ? "QUARANTINED" : "HIBERNATED", null);
        this.client.send({
          type: "SLOT_ALERT",
          slot_id: cmd.slot_id,
          job_id: cmd.job_id,
          reason: res.alert_reason,
          detail: res.detail,
        });
      } else {
        this.client.send({
          type: "JOB_RESULT",
          slot_id: cmd.slot_id,
          job_id: cmd.job_id,
          status: "error",
          output_path: null,
          summary_path: null,
          checksum_sha256: null,
          error_code: res.error_code,
        });
        this.client.setState("IDLE", null);
        void this.client.emitHeartbeat();
      }
    } catch (err) {
      if (this.client.getActiveJobId() !== cmd.job_id) {
        return;
      }
      this.client.setState("HIBERNATED", null);
      this.client.send({
        type: "SLOT_ALERT",
        slot_id: cmd.slot_id,
        job_id: cmd.job_id,
        reason: "DOM_ERROR",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  public handleTabRemoved(closedTabId: number): void {
    if (this.anchorTabId !== null && closedTabId === this.anchorTabId) {
      this.anchorTabId = null;
      return;
    }
    if (this.workerTabId === null || closedTabId !== this.workerTabId) {
      return;
    }
    const lostJob = this.client.getActiveJobId();
    const slotId = this.client.getSlotId();
    this.workerTabId = null;

    if (!slotId) return;
    // If no job was actively running, simply return cleanly to HIBERNATED without quarantining!
    if (!lostJob) {
      this.client.setState("HIBERNATED", null);
      void this.client.emitHeartbeat();
      return;
    }

    this.client.setState("HIBERNATED", null);
    this.client.send({
      type: "SLOT_ALERT",
      slot_id: slotId,
      job_id: lostJob,
      reason: "DOM_ERROR",
      detail: "Worker tab was closed during active job",
    });
  }
}
