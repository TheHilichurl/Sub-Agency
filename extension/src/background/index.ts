import { DaemonToExtMessage, DispatchJobCommand } from "../shared/protocol";
import { applyProfileProxy, NativeClient } from "./nativeClient";

let workerTabId: number | null = null;
let client: NativeClient | null = null;

async function resolveProfileDir(): Promise<string> {
  const stored = await chrome.storage.local.get(["profile_dir"]);
  if (typeof stored.profile_dir === "string" && stored.profile_dir.trim().length > 0) {
    return stored.profile_dir;
  }
  return "Profile 1";
}

async function waitForTabComplete(tabId: number, timeoutMs = 30_000): Promise<void> {
  const current = await chrome.tabs.get(tabId);
  if (current.status === "complete") return;

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error(`Timed out waiting for tab ${tabId} load`));
    }, timeoutMs);

    const listener = (updatedId: number, info: chrome.tabs.TabChangeInfo) => {
      if (updatedId === tabId && info.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function handleWakeTab(targetUrl: string): Promise<void> {
  if (!client) return;
  client.setState("WAKING");

  if (workerTabId !== null) {
    try {
      await chrome.tabs.update(workerTabId, { url: targetUrl, active: true });
    } catch {
      workerTabId = null;
    }
  }

  if (workerTabId === null) {
    const created = await chrome.tabs.create({ url: targetUrl, active: true });
    workerTabId = created.id ?? null;
  }

  if (workerTabId !== null) {
    await waitForTabComplete(workerTabId);
    client.setState("IDLE", null);
    await client.emitHeartbeat();
  }
}

async function handleHibernateTab(): Promise<void> {
  if (!client) return;
  if (workerTabId !== null) {
    try {
      await chrome.tabs.update(workerTabId, { url: "about:blank" });
      await chrome.tabs.discard(workerTabId);
    } catch {
      workerTabId = null;
    }
  }
  client.setState("HIBERNATED", null);
}

async function handleRecycleTab(mode: "new_chat" | "reload"): Promise<void> {
  if (!client || workerTabId === null) return;
  client.setState("RECYCLING", null);
  if (mode === "reload") {
    await chrome.tabs.reload(workerTabId);
    await waitForTabComplete(workerTabId);
  } else {
    try {
      await chrome.tabs.sendMessage(workerTabId, { type: "RECYCLE_NEW_CHAT" });
    } catch {
      await chrome.tabs.reload(workerTabId);
      await waitForTabComplete(workerTabId);
    }
  }
  client.setState("IDLE", null);
  await client.emitHeartbeat();
}

async function handleDispatchJob(cmd: DispatchJobCommand): Promise<void> {
  if (!client) return;
  client.setState("BUSY", cmd.job_id);
  if (workerTabId === null) {
    await handleWakeTab(cmd.target_url);
  }
  if (workerTabId === null) {
    client.send({
      type: "SLOT_ALERT",
      slot_id: cmd.slot_id,
      job_id: cmd.job_id,
      reason: "DOM_ERROR",
      detail: "Failed to allocate worker tab",
    });
    return;
  }

  try {
    const res = (await chrome.tabs.sendMessage(workerTabId, {
      type: "EXECUTE_JOB",
      payload: cmd,
    })) as
      | { ok: true; artifact: string; summary: string; checksum_sha256: string }
      | { ok: false; error_code: string; detail: string; alert_reason?: "NEEDS_HUMAN" | "SESSION_EXPIRED" | "DOM_ERROR" | "RATE_LIMITED" };

    if (res.ok) {
      await client.sendJobResult(cmd.job_id, res.artifact, res.summary, res.checksum_sha256);
    } else if (res.alert_reason) {
      client.setState("QUARANTINED", null);
      client.send({
        type: "SLOT_ALERT",
        slot_id: cmd.slot_id,
        job_id: cmd.job_id,
        reason: res.alert_reason,
        detail: res.detail,
      });
    } else {
      client.send({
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
    client.send({
      type: "SLOT_ALERT",
      slot_id: cmd.slot_id,
      job_id: cmd.job_id,
      reason: "DOM_ERROR",
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

async function onDaemonCommand(cmd: DaemonToExtMessage): Promise<void> {
  switch (cmd.type) {
    case "WAKE_TAB":
      await handleWakeTab(cmd.target_url);
      break;
    case "DISPATCH_JOB":
      await handleDispatchJob(cmd);
      break;
    case "RECYCLE_TAB":
      await handleRecycleTab(cmd.mode);
      break;
    case "HIBERNATE_TAB":
      await handleHibernateTab();
      break;
    case "ERROR":
      console.warn("[blindbox-broker] daemon error:", cmd.message);
      break;
  }
}

async function bootstrap(): Promise<void> {
  const profileDir = await resolveProfileDir();
  client = new NativeClient({
    profileDir,
    connectNative: (name) => chrome.runtime.connectNative(name),
    onRegistered: async (ack) => {
      await applyProfileProxy(ack.proxy_url);
    },
    onCommand: onDaemonCommand,
    getTabId: () => workerTabId,
    getHeapMb: async () => {
      if (workerTabId === null) return null;
      try {
        const res = (await chrome.tabs.sendMessage(workerTabId, {
          type: "GET_HEAP_METRICS",
        })) as { heap_mb?: number } | undefined;
        return typeof res?.heap_mb === "number" ? res.heap_mb : null;
      } catch {
        return null;
      }
    },
  });

  chrome.tabs.onRemoved.addListener((closedTabId) => {
    if (workerTabId !== null && closedTabId === workerTabId) {
      const lostJob = client?.getActiveJobId() ?? null;
      workerTabId = null;
      const slotId = client?.getSlotId();
      if (slotId && lostJob) {
        client?.setState("QUARANTINED", null);
        client?.send({
          type: "SLOT_ALERT",
          slot_id: slotId,
          job_id: lostJob,
          reason: "DOM_ERROR",
          detail: "Worker tab was closed unexpectedly mid-job",
        });
      }
    }
  });

  client.start();
}

void bootstrap();
