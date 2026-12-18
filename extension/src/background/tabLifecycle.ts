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

export class TabLifecycleController {
  private workerTabId: number | null = null;
  private anchorTabId: number | null = null;
  private zeroDomMode = true;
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
      void this.closeDuplicateWorkerTabs(tabId, "https://gemini.google.com");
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

    if (jobIdForStatus) {
      this.client.sendLoadingStatus(jobIdForStatus, "Loading Gemini page…");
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
              this.client.sendLoadingStatus(jobIdForStatus, `Loading Gemini page… (${sec}s)`);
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
    try {
      const allTabs = await this.tabs.query({});
      for (const t of allTabs) {
        if (typeof t.id !== "number" || t.id === keepTabId) continue;
        const u = (t.url || t.pendingUrl || "").toLowerCase();
        // Never close user's /usage monitor tab or Claude/DeepSeek setup tabs!
        if (u.includes("/usage") || u.includes("claude.ai") || u.includes("deepseek.com")) {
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

    try {
      const origin = expectedOriginOf(targetUrl);
      if (this.workerTabId !== null) {
        try {
          await this.tabs.update(this.workerTabId, { url: targetUrl, active: true });
        } catch {
          this.workerTabId = null;
        }
      }

      if (this.workerTabId === null && this.tabs.query) {
        try {
          // Query ALL tabs (including pendingUrl & blank/newtab) so we NEVER open a duplicate tab!
          const allTabs = await this.tabs.query({});
          const exact = allTabs.find((t) => {
            const u = t.url || t.pendingUrl || "";
            return (
              typeof t.id === "number" &&
              origin &&
              u.startsWith(origin) &&
              !u.includes("/usage")
            );
          });
          const reusable =
            exact ??
            allTabs.find((t) => {
              const u = (t.url || t.pendingUrl || "").toLowerCase();
              return (
                typeof t.id === "number" &&
                (u === "about:blank" || u.startsWith("chrome://newtab") || u === "")
              );
            });
          if (reusable && typeof reusable.id === "number") {
            this.workerTabId = reusable.id;
            const curU = reusable.url || reusable.pendingUrl || "";
            if (!origin || !curU.startsWith(origin)) {
              await this.tabs.update(this.workerTabId, { url: targetUrl, active: true });
            }
          }
        } catch {
          // fallback below
        }
      }

      if (this.workerTabId === null) {
        try {
          const created = await this.tabs.create({ url: targetUrl, active: true });
          this.workerTabId = created.id ?? null;
        } catch (tabErr) {
          if (this.windows) {
            const win = await this.windows.create({
              url: targetUrl,
              focused: false,
              width: 1280,
              height: 720,
            });
            this.workerTabId = win?.tabs?.[0]?.id ?? null;
          } else {
            throw tabErr;
          }
        }
      }

      if (this.workerTabId !== null) {
        await this.closeDuplicateWorkerTabs(this.workerTabId, origin);
        await this.waitForTabComplete(this.workerTabId, origin, 180_000, preserveBusyJobId);

        const loaded = await this.tabs.get(this.workerTabId);
        // Clean up any anchor blank tab & bring conversation window to normal visible state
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
          // Activate the worker tab silently WITHOUT calling windows.update({ state: "normal" }),
          // because windows.update forces hidden/transparent Chrome worker windows back into view!
          await this.tabs.update(this.workerTabId, { active: true });
        } catch {
          // ignore non-critical tab activation error
        }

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
        this.client.sendLoadingStatus(jobIdForStatus, `Loading Gemini UI… (${sec}s)`);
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
        // Strictly keep ONLY 1 tab per profile AND destroy the old Gemini renderer process
        // (tabs.update to about:blank retains ~350 MB in Chrome BFCache; create+remove frees it immediately!)
        if (this.tabs.remove) {
          const blank = await this.tabs.create({ url: "about:blank", active: false });
          this.workerTabId = blank.id ?? null;
          if (this.workerTabId !== null && this.workerTabId !== oldTabId) {
            await this.tabs.remove(oldTabId);
          }
        } else {
          await this.tabs.update(oldTabId, { url: "about:blank" });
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
      // while keeping 1 tiny about:blank anchor tab (~15 MB) so the profile window stays alive!
      const oldTabId = this.workerTabId;
      try {
        if (this.tabs.remove) {
          const blank = await this.tabs.create({ url: "about:blank", active: false });
          this.workerTabId = blank.id ?? null;
          if (this.workerTabId !== null && this.workerTabId !== oldTabId) {
            await this.tabs.remove(oldTabId);
          }
        } else {
          await this.tabs.update(oldTabId, { url: "about:blank" });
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
    const tid = this.workerTabId;
    // Clear tracked IDs BEFORE closing so chrome.tabs.onRemoved never fires a false DOM_ERROR alert!
    this.workerTabId = null;
    this.anchorTabId = null;
    this.client.setState("HIBERNATED", null);
    if (tid !== null) {
      try {
        const tab = await this.tabs.get(tid);
        if (typeof tab.windowId === "number" && this.windows?.remove) {
          await this.windows.remove(tab.windowId);
          return;
        }
      } catch {
        // fall through to tab removal
      }
      if (this.tabs.remove) {
        try {
          await this.tabs.remove(tid);
        } catch {
          // ignore
        }
      }
      return;
    }
    if (this.tabs.query && this.windows?.remove) {
      try {
        const tabs = await this.tabs.query({ url: "*://gemini.google.com/*" });
        const wid = tabs[0]?.windowId;
        if (typeof wid === "number") {
          await this.windows.remove(wid);
        }
      } catch {
        // ignore
      }
    }
  }

  public async dispatchJob(cmd: DispatchJobCommand): Promise<void> {
    this.zeroDom.abortActive();
    this.client.setState("BUSY", cmd.job_id);
    // Fresh job dispatch always starts a clean Zero-DOM conversation (follow-up turns use sendFollowupPrompt)
    this.zeroDom.clearConversation();

    // Zero-DOM Fast Lane: execute directly via authenticated Chrome fetch() with ~0 MB Renderer RAM!
    // Automatically skips to hidden Native Tab whenever binary/media upload (PDF/images/video) is needed,
    // Task mode is selected, or model header isn't learned yet — and ALWAYS falls back to Native Tab on any error!
    const useZeroDom =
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
      const zRes = await this.zeroDom.executePrompt({
        jobId: cmd.job_id,
        promptText: wrappedPrompt,
        delimiterNonce: cmd.delimiter_nonce,
        requestedModel: cmd.selected_model,
        modelHeaderHint: cmd.model_header_hint,
        modelEndpointHint: cmd.model_endpoint_hint,
        timeoutMs: 180_000,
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
      if (zRes.ok) {
        await this.client.sendJobResult(
          cmd.job_id,
          zRes.artifact,
          zRes.summary,
          zRes.checksum_sha256,
          zRes.result_kind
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
      this.client.sendLoadingStatus(cmd.job_id, "Loading Gemini tab (fallback)…");
    }

    const targetOrigin = expectedOriginOf(cmd.target_url);
    if (this.workerTabId === null) {
      await this.wakeTab(cmd.target_url, cmd.job_id);
    } else {
      await this.closeDuplicateWorkerTabs(this.workerTabId, targetOrigin);
      try {
        const curTab = await this.tabs.get(this.workerTabId);
        const curUrl = curTab?.url || curTab?.pendingUrl || "";
        // If existing tab is blank or not yet on Gemini, navigate & wait for full page load!
        if (!targetOrigin || !curUrl.startsWith(targetOrigin)) {
          this.client.sendLoadingStatus(cmd.job_id, "Loading Gemini page…");
          await this.tabs.update(this.workerTabId, { url: cmd.target_url, active: true });
          await this.waitForTabComplete(this.workerTabId, targetOrigin, 180_000, cmd.job_id);
        } else if (curTab.status !== "complete") {
          // Slow network: tab is STILL spinning on gemini.google.com — wait cleanly instead of failing!
          await this.waitForTabComplete(this.workerTabId, targetOrigin, 180_000, cmd.job_id);
        } else if (/\/app\/[a-zA-Z0-9_-]{4,}/.test(curUrl)) {
          await this.tabs.sendMessage(this.workerTabId, { type: "RECYCLE_NEW_CHAT" }).catch(() => {});
          await new Promise((r) => setTimeout(r, 250));
        }
      } catch {
        // Fallback: tab may have closed or failed to load — wake fresh tab
        this.workerTabId = null;
        await this.wakeTab(cmd.target_url, cmd.job_id);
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

    // Guarantee MAIN-world Zero-Render NetTap is installed even on pre-existing Chrome tabs
    void this.ensureMainWorldNetTap(this.workerTabId);

    // Strict Readiness Gate: NEVER inject/send prompt data until Gemini's composer UI is genuinely mounted (up to 180s)!
    const ready = await this.waitForDomHydration(180_000, cmd.job_id);
    if (!ready) {
      this.client.setState("HIBERNATED", null);
      this.client.send({
        type: "SLOT_ALERT",
        slot_id: cmd.slot_id,
        job_id: cmd.job_id,
        reason: "DOM_ERROR",
        detail: "SLOW_NETWORK_LOAD: Timed out (180s) waiting for Gemini page & composer UI to finish loading",
      });
      return;
    }

    try {
      let res:
        | {
            ok: true;
            artifact: string;
            summary: string;
            checksum_sha256: string;
            result_kind?: JobResultKind;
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
          res.result_kind ?? "artifact"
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
          const zUpgrade = await this.zeroDom.executePrompt({
            jobId: cmd.job_id,
            promptText: wrappedPrompt,
            delimiterNonce: cmd.delimiter_nonce,
            requestedModel: cmd.selected_model,
            modelHeaderHint: cmd.model_header_hint,
            modelEndpointHint: cmd.model_endpoint_hint,
            timeoutMs: 180_000,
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
              zUpgrade.result_kind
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
    // v1.4.1 Zero-DOM Continuation Upgrade: if Zero-DOM mode is active and no binary media is attached,
    // allow Turn 1+ follow-ups to upgrade to Zero-DOM even if an earlier turn fell back to DOM (provided
    // the model header is now learned!), avoiding getting trapped on a slow DOM tab for subsequent turns!
    const canZeroDomFollowup =
      !hasBinaryMediaPayloads(cmd.context_payloads) &&
      (this.zeroDom.hasConversation(cmd.job_id) ||
        (this.zeroDomMode &&
          cmd.turn_index === 1 &&
          (await this.zeroDom.canHandleModel(this.zeroDom.getLastRequestedModel()))));
    if (canZeroDomFollowup) {
      let zRes = await this.zeroDom.executePrompt({
        jobId: cmd.job_id,
        promptText: cmd.prompt_text,
        delimiterNonce: cmd.delimiter_nonce,
        requestedModel: this.zeroDom.getLastRequestedModel(),
        preferLowEffort: Boolean(cmd.adaptive_low_effort),
        timeoutMs: 180_000,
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
      // v1.1.2 Self-Healing Turn-2+ Retry: if Zero-DOM returned empty or transient stream error on a
      // follow-up turn, refresh SNlM0e/f.sid tokens and retry ONCE on the same conversation instead of
      // throwing away all Turn-1 work and failing over from scratch!
      if (
        !zRes.ok &&
        (zRes.error_code === "ZERO_DOM_EMPTY" ||
          zRes.error_code === "ZERO_DOM_STREAM_ERROR" ||
          zRes.error_code === "ZERO_DOM_FETCH_ERROR" ||
          zRes.error_code === "GEMINI_TRANSIENT_ERROR")
      ) {
        // v1.4.0 Zero-Quota [cid] Reload Recovery FIRST before burning a retry turn!
        this.client.sendLoadingStatus(cmd.job_id, "⚡ Reloading conversation [cid] (0 quota)…");
        const recovered = await this.zeroDom.recoverCompletedResponseFromCid(
          cmd.job_id,
          cmd.delimiter_nonce
        );
        if (recovered && recovered.ok) {
          zRes = recovered;
        } else {
          this.client.sendLoadingStatus(cmd.job_id, "⚡ Refreshing Gemini session & retrying turn…");
          zRes = await this.zeroDom.executePrompt({
            jobId: cmd.job_id,
            promptText: cmd.prompt_text,
            delimiterNonce: cmd.delimiter_nonce,
            requestedModel: this.zeroDom.getLastRequestedModel(),
            preferLowEffort: Boolean(cmd.adaptive_low_effort),
            forceRefreshTokens: true,
            timeoutMs: 180_000,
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
      }
      if (zRes.ok) {
        await this.client.sendJobResult(
          cmd.job_id,
          zRes.artifact,
          zRes.summary,
          zRes.checksum_sha256,
          zRes.result_kind
        );
        this.client.setState("IDLE", null);
        void this.client.emitHeartbeat();
        return;
      }
      if (!zRes.fallbackToTab || this.workerTabId === null) {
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
    }
    // If Turn 1 ran via Zero-DOM (so no Gemini tab was open yet) and Turn 2 requires a binary media upload
    // (e.g. scanned PDF or PNG screenshot), seamlessly wake & hydrate a hidden Gemini tab instead of failing!
    let tabReady = false;
    if (this.workerTabId !== null) {
      try {
        const cur = await this.tabs.get(this.workerTabId);
        tabReady = (cur?.url || "").includes("gemini.google.com");
      } catch {
        this.workerTabId = null;
      }
    }
    if (!tabReady) {
      await this.wakeTab("https://gemini.google.com/app", cmd.job_id);
      if (this.workerTabId !== null) {
        void this.ensureMainWorldNetTap(this.workerTabId);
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

    try {
      let res:
        | {
            ok: true;
            artifact: string;
            summary: string;
            checksum_sha256: string;
            result_kind?: JobResultKind;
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
          res.result_kind ?? "artifact"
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
