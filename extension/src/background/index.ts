import { DaemonToExtMessage } from "../shared/protocol";
import { applyProfileProxy, NativeClient } from "./nativeClient";
import { TabLifecycleController } from "./tabLifecycle";

let lifecycle: TabLifecycleController | null = null;
let client: NativeClient | null = null;

async function resolveProfileDir(): Promise<string> {
  const stored = await chrome.storage.local.get(["profile_dir"]);
  if (typeof stored.profile_dir === "string" && stored.profile_dir.trim().length > 0) {
    return stored.profile_dir;
  }
  return "Profile 1";
}

async function onDaemonCommand(cmd: DaemonToExtMessage): Promise<void> {
  if (!lifecycle) return;
  switch (cmd.type) {
    case "WAKE_TAB":
      await lifecycle.wakeTab(cmd.target_url);
      break;
    case "DISPATCH_JOB":
      await lifecycle.dispatchJob(cmd);
      break;
    case "RECYCLE_TAB":
      await lifecycle.recycleTab(cmd.mode);
      break;
    case "HIBERNATE_TAB":
      await lifecycle.hibernateTab();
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
    getTabId: () => lifecycle?.getWorkerTabId() ?? null,
    getHeapMb: async () => {
      const tid = lifecycle?.getWorkerTabId() ?? null;
      if (tid === null) return null;
      try {
        const res = (await chrome.tabs.sendMessage(tid, {
          type: "GET_HEAP_METRICS",
        })) as { heap_mb?: number } | undefined;
        return typeof res?.heap_mb === "number" ? res.heap_mb : null;
      } catch {
        return null;
      }
    },
  });

  lifecycle = new TabLifecycleController(client, chrome.tabs);

  chrome.tabs.onRemoved.addListener((closedTabId) => {
    lifecycle?.handleTabRemoved(closedTabId);
  });

  client.start();
}

void bootstrap();
