import {
  DispatchJobCommand,
  DomHealthReport,
  FollowupPromptCommand,
  JobResultKind,
  RecycleMode,
} from "../shared/protocol";
import { NativeClient } from "./nativeClient";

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

  constructor(
    private readonly client: NativeClient,
    private readonly tabs: TabsApiLike,
    private readonly windows?: WindowsApiLike
  ) {}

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
    timeoutMs = 90_000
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

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const startedAt = Date.now();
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

      // Polling safety net: if status="complete" event was missed or a slow third-party tracker keeps
      // Chrome spinning while Gemini's SPA DOM is already hydrated, detect readiness cleanly!
      const poller = setInterval(() => {
        void (async () => {
          try {
            const t = await this.tabs.get(tabId);
            if (t.status === "complete" && matchesUrl(t.url)) {
              finish();
              return;
            }
            if (Date.now() - startedAt >= 500 && matchesUrl(t.url)) {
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
      }, 120);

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
            return typeof t.id === "number" && origin && u.startsWith(origin);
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
        await this.waitForTabComplete(this.workerTabId, origin);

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

        // Wait for SPA (Angular rich-textarea) hydration (up to 30s on slow networks)
        const hydrated = await this.waitForDomHydration(30_000);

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

  private async waitForDomHydration(maxWaitMs: number): Promise<boolean> {
    if (this.workerTabId === null) return false;
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      try {
        const report = (await this.tabs.sendMessage(this.workerTabId, {
          type: "CHECK_DOM_HEALTH",
        })) as DomHealthReport | undefined;
        if (report?.ok) {
          return true;
        }
      } catch {
        // content script may still be initializing
      }
      await new Promise((r) => setTimeout(r, 100));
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
    if (this.workerTabId !== null) {
      try {
        // Strictly keep ONLY 1 tab per profile: park on about:blank (frees Gemini SPA V8 heap)
        // WITHOUT spawning a 2nd anchor tab!
        await this.tabs.update(this.workerTabId, { url: "about:blank" });
        await this.closeDuplicateWorkerTabs(this.workerTabId, "https://gemini.google.com");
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
    if (this.workerTabId === null) return;
    this.client.setState("RECYCLING", null);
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
    this.client.setState("BUSY", cmd.job_id);
    if (this.workerTabId === null) {
      await this.wakeTab(cmd.target_url, cmd.job_id);
    } else {
      await this.closeDuplicateWorkerTabs(this.workerTabId, expectedOriginOf(cmd.target_url));
      // Ensure a brand-new DISPATCH_JOB always starts on a fresh /app chat (never appends into an old conversation!)
      try {
        const curTab = await this.tabs.get(this.workerTabId);
        if (curTab?.url && /\/app\/[a-zA-Z0-9_-]{4,}/.test(curTab.url)) {
          await this.tabs.sendMessage(this.workerTabId, { type: "RECYCLE_NEW_CHAT" }).catch(() => {});
          await new Promise((r) => setTimeout(r, 250));
        }
      } catch {
        // ignore transient tabs.get errors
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
