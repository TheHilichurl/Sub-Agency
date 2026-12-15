import { DaemonToExtMessage, QuotaInfo } from "../shared/protocol";
import { applyProfileProxy, NativeClient } from "./nativeClient";
import { TabLifecycleController } from "./tabLifecycle";

const KEEPALIVE_ALARM = "blindbox_keepalive";

let lifecycle: TabLifecycleController | null = null;
let client: NativeClient | null = null;

async function resolveProfileDir(): Promise<string> {
  const stored = await chrome.storage.local.get(["profile_dir"]);
  if (typeof stored.profile_dir === "string" && stored.profile_dir.trim().length > 0) {
    return stored.profile_dir;
  }
  return "Profile 1";
}

let activeSelectedModel: string | null = null;

async function tryBindProfileFromUrl(url?: string): Promise<void> {
  if (!url) return;
  try {
    const parsed = new URL(url);
    let profileDir: string | null = null;
    if (parsed.hostname === "127.0.0.1" && parsed.pathname === "/bind-profile") {
      profileDir = parsed.searchParams.get("profile_dir")?.trim() ?? null;
    } else if (parsed.hash && parsed.hash.includes("subagents_profile=")) {
      const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
      profileDir = hashParams.get("subagents_profile")?.trim() ?? null;
    }
    if (!profileDir) return;
    await chrome.storage.local.set({ profile_dir: profileDir });
    client?.rebindProfile(profileDir);
  } catch {
    // ignore malformed URL
  }
}

async function queryTabQuota(tabId: number | null): Promise<QuotaInfo | null> {
  let targetTabId = tabId;
  if (targetTabId !== null && chrome.tabs?.get) {
    try {
      const tab = await chrome.tabs.get(targetTabId);
      if (!(tab.url ?? "").includes("gemini.google.com")) {
        targetTabId = null;
      }
    } catch {
      targetTabId = null;
    }
  }
  if (targetTabId === null && chrome.tabs?.query) {
    try {
      const tabs = await chrome.tabs.query({ url: "*://gemini.google.com/*" });
      targetTabId = tabs[0]?.id ?? null;
    } catch {
      targetTabId = null;
    }
  }
  if (targetTabId === null) return null;
  try {
    const res = (await chrome.tabs.sendMessage(targetTabId, {
      type: "GET_QUOTA_METRICS",
    })) as { quota?: QuotaInfo } | undefined;
    return res?.quota ?? null;
  } catch {
    return null;
  }
}

async function applyAssetDiet(enabled: boolean): Promise<void> {
  if (!chrome.declarativeNetRequest?.updateEnabledRulesets) return;
  try {
    await chrome.declarativeNetRequest.updateEnabledRulesets(
      enabled
        ? { enableRulesetIds: ["asset_diet"] }
        : { disableRulesetIds: ["asset_diet"] }
    );
  } catch (err) {
    console.warn("[blindbox-broker] updateEnabledRulesets failed:", err);
  }
}

async function onDaemonCommand(cmd: DaemonToExtMessage): Promise<void> {
  if (!lifecycle) return;
  switch (cmd.type) {
    case "WAKE_TAB":
      await lifecycle.wakeTab(cmd.target_url);
      break;
    case "DISPATCH_JOB":
      if (!cmd.selected_model && activeSelectedModel) {
        cmd.selected_model = activeSelectedModel;
      }
      await lifecycle.dispatchJob(cmd);
      break;
    case "SET_MODEL": {
      activeSelectedModel = cmd.model;
      let targetTab = lifecycle.getWorkerTabId();
      if (targetTab === null && chrome.tabs?.query) {
        try {
          const tabs = await chrome.tabs.query({ url: "*://gemini.google.com/*" });
          targetTab = tabs[0]?.id ?? null;
        } catch {
          targetTab = null;
        }
      }
      if (targetTab !== null) {
        try {
          await chrome.tabs.sendMessage(targetTab, {
            type: "SET_MODEL",
            model: cmd.model,
          });
          const q = await queryTabQuota(targetTab);
          if (q) client?.sendQuotaUpdate(q);
        } catch {
          // ignore if content script not ready
        }
      }
      break;
    }
    case "RECYCLE_TAB":
      await lifecycle.recycleTab(cmd.mode);
      break;
    case "HIBERNATE_TAB":
      await lifecycle.hibernateTab();
      break;
    case "PROBE_QUOTA": {
      const quota = await queryTabQuota(lifecycle.getWorkerTabId());
      if (quota) {
        client?.sendQuotaUpdate(quota);
      }
      break;
    }
    case "SET_ASSET_DIET":
      await applyAssetDiet(cmd.enabled);
      break;
    case "UPDATE_SELECTORS": {
      const tid = lifecycle.getWorkerTabId();
      if (tid !== null) {
        try {
          await chrome.tabs.sendMessage(tid, {
            type: "UPDATE_SELECTORS",
            selectors: cmd.selectors,
          });
        } catch {
          // ignore if content script not ready
        }
      }
      break;
    }
    case "CLOSE_SETUP_WINDOW":
      await lifecycle.closeSetupWindow();
      break;
    case "ERROR":
      console.warn("[blindbox-broker] daemon error:", cmd.message);
      break;
  }
}

async function bootstrap(): Promise<void> {
  if (chrome.tabs?.query) {
    try {
      const allTabs = await chrome.tabs.query({});
      for (const tab of allTabs) {
        if (tab.url) {
          await tryBindProfileFromUrl(tab.url);
        }
      }
    } catch {
      // ignore initial tab scan failures
    }
  }

  const profileDir = await resolveProfileDir();
  client = new NativeClient({
    profileDir,
    connectNative: (name) => chrome.runtime.connectNative(name),
    onRegistered: async (ack) => {
      await applyProfileProxy(ack.proxy_url);
      if (typeof ack.asset_diet_enabled === "boolean") {
        await applyAssetDiet(ack.asset_diet_enabled);
      }
      if (ack.selected_model) {
        activeSelectedModel = ack.selected_model;
      }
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
    getQuota: () => queryTabQuota(lifecycle?.getWorkerTabId() ?? null),
  });

  lifecycle = new TabLifecycleController(client, chrome.tabs, chrome.windows);

  chrome.tabs.onRemoved.addListener((closedTabId) => {
    lifecycle?.handleTabRemoved(closedTabId);
  });

  chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    const candidateUrl = changeInfo.url ?? tab.url;
    if (
      candidateUrl &&
      (candidateUrl.includes("/bind-profile?") || candidateUrl.includes("subagents_profile="))
    ) {
      void tryBindProfileFromUrl(candidateUrl);
    }
  });

  if (chrome.alarms) {
    await chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === KEEPALIVE_ALARM) {
        client?.ensureConnected();
        void client?.emitHeartbeat();
      }
    });
  }

  client.start();
}

void bootstrap();
