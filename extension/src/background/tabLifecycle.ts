import { DispatchJobCommand, RecycleMode } from "../shared/protocol";
import { NativeClient } from "./nativeClient";

export interface TabsApiLike {
  get(tabId: number): Promise<{ id?: number; status?: string }>;
  create(props: { url: string; active?: boolean }): Promise<{ id?: number }>;
  update(tabId: number, props: { url?: string; active?: boolean }): Promise<{ id?: number }>;
  reload(tabId: number): Promise<void>;
  discard(tabId: number): Promise<unknown>;
  sendMessage(tabId: number, message: unknown): Promise<unknown>;
  onUpdated: {
    addListener(cb: (tabId: number, info: { status?: string }) => void): void;
    removeListener(cb: (tabId: number, info: { status?: string }) => void): void;
  };
}

export class TabLifecycleController {
  private workerTabId: number | null = null;

  constructor(
    private readonly client: NativeClient,
    private readonly tabs: TabsApiLike
  ) {}

  public getWorkerTabId(): number | null {
    return this.workerTabId;
  }

  public async waitForTabComplete(tabId: number, timeoutMs = 30_000): Promise<void> {
    const current = await this.tabs.get(tabId);
    if (current.status === "complete") return;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.tabs.onUpdated.removeListener(listener);
        reject(new Error(`Timed out waiting for tab ${tabId} load`));
      }, timeoutMs);

      const listener = (updatedId: number, info: { status?: string }) => {
        if (updatedId === tabId && info.status === "complete") {
          clearTimeout(timer);
          this.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      };
      this.tabs.onUpdated.addListener(listener);
    });
  }

  public async wakeTab(targetUrl: string): Promise<void> {
    this.client.setState("WAKING");

    if (this.workerTabId !== null) {
      try {
        await this.tabs.update(this.workerTabId, { url: targetUrl, active: true });
      } catch {
        this.workerTabId = null;
      }
    }

    if (this.workerTabId === null) {
      const created = await this.tabs.create({ url: targetUrl, active: true });
      this.workerTabId = created.id ?? null;
    }

    if (this.workerTabId !== null) {
      await this.waitForTabComplete(this.workerTabId);
      this.client.setState("IDLE", null);
      await this.client.emitHeartbeat();
    }
  }

  public async hibernateTab(): Promise<void> {
    if (this.workerTabId !== null) {
      try {
        await this.tabs.update(this.workerTabId, { url: "about:blank" });
        await this.tabs.discard(this.workerTabId);
      } catch {
        this.workerTabId = null;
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

  public async dispatchJob(cmd: DispatchJobCommand): Promise<void> {
    this.client.setState("BUSY", cmd.job_id);
    if (this.workerTabId === null) {
      await this.wakeTab(cmd.target_url);
    }
    if (this.workerTabId === null) {
      this.client.setState("QUARANTINED", null);
      this.client.send({
        type: "SLOT_ALERT",
        slot_id: cmd.slot_id,
        job_id: cmd.job_id,
        reason: "DOM_ERROR",
        detail: "Failed to allocate worker tab",
      });
      return;
    }

    try {
      const res = (await this.tabs.sendMessage(this.workerTabId, {
        type: "EXECUTE_JOB",
        payload: cmd,
      })) as
        | { ok: true; artifact: string; summary: string; checksum_sha256: string }
        | {
            ok: false;
            error_code: string;
            detail: string;
            alert_reason?: "NEEDS_HUMAN" | "SESSION_EXPIRED" | "DOM_ERROR" | "RATE_LIMITED";
          };

      if (res.ok) {
        await this.client.sendJobResult(
          cmd.job_id,
          res.artifact,
          res.summary,
          res.checksum_sha256
        );
      } else if (res.alert_reason) {
        this.client.setState("QUARANTINED", null);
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
      }
    } catch (err) {
      this.client.setState("QUARANTINED", null);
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
    if (this.workerTabId === null || closedTabId !== this.workerTabId) {
      return;
    }
    const lostJob = this.client.getActiveJobId();
    const slotId = this.client.getSlotId();
    this.workerTabId = null;

    if (slotId) {
      this.client.setState("QUARANTINED", null);
      this.client.send({
        type: "SLOT_ALERT",
        slot_id: slotId,
        job_id: lostJob,
        reason: "DOM_ERROR",
        detail: "Worker tab was closed unexpectedly",
      });
    }
  }
}
