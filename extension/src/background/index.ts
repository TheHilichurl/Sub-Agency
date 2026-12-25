import { DaemonToExtMessage, DiscoveredModel, EXTENSION_VERSION, QuotaInfo } from "../shared/protocol";
import { detectProviderFromUrl } from "../shared/provider";
import { parseClaudeUsagePayload, TelemetryRingBuffer } from "../shared/telemetry";
import { parseUsagePageText } from "../content/quotaDetector";
import { applyProfileProxy, NativeClient } from "./nativeClient";
import { inferProviderFromModel, TabLifecycleController } from "./tabLifecycle";

const KEEPALIVE_ALARM = "blindbox_keepalive";

let lifecycle: TabLifecycleController | null = null;
let client: NativeClient | null = null;
const runtimeTelemetry = new TelemetryRingBuffer(200);

async function probeClaudeUsageSilent(): Promise<void> {
  try {
    let outcome:
      | { kind: "connected"; usage: unknown | null; orgCount: number }
      | { kind: "logged_out" }
      | { kind: "unknown" } = { kind: "unknown" };

    const inspectOrgFetch = async (): Promise<typeof outcome> => {
      try {
        const orgRes = await fetch("https://claude.ai/api/organizations", {
          credentials: "include",
          headers: { Accept: "application/json" },
        });
        const ct = (orgRes.headers.get("content-type") || "").toLowerCase();
        if (orgRes.status === 401) {
          return { kind: "logged_out" };
        }
        if (orgRes.ok && ct.includes("json")) {
          const orgs = (await orgRes.json()) as Array<{ uuid?: string }>;
          const orgId = Array.isArray(orgs) ? orgs[0]?.uuid : undefined;
          if (!orgId) {
            return { kind: "logged_out" };
          }
          try {
            const usageRes = await fetch(
              `https://claude.ai/api/organizations/${encodeURIComponent(orgId)}/usage`,
              { credentials: "include", headers: { Accept: "application/json" } },
            );
            if (usageRes.ok) {
              const usage = await usageRes.json().catch(() => null);
              return { kind: "connected", usage, orgCount: orgs.length };
            }
          } catch {
            // Usage endpoint optional; org membership already proves live session
          }
          return { kind: "connected", usage: null, orgCount: orgs.length };
        }
        if (orgRes.status === 403 && ct.includes("json")) {
          const body = (await orgRes.json().catch(() => null)) as { error?: { type?: string } } | null;
          if (body?.error?.type === "authentication_error") {
            return { kind: "logged_out" };
          }
        }
      } catch {
        // SW direct fetch blocked or offline; fall back to open tab if present
      }
      return { kind: "unknown" };
    };

    outcome = await inspectOrgFetch();

    // Same-origin fallback inside an open claude.ai tab when Cloudflare/SW blocks background fetch
    if (outcome.kind === "unknown" && chrome.tabs?.query && chrome.scripting?.executeScript) {
      const tabs = await chrome.tabs.query({ url: "*://claude.ai/*" });
      const claudeTab = tabs.find((t) => typeof t.id === "number");
      if (claudeTab && typeof claudeTab.id === "number") {
        const results = await chrome.scripting.executeScript({
          target: { tabId: claudeTab.id },
          func: async () => {
            try {
              const orgRes = await fetch("https://claude.ai/api/organizations", {
                credentials: "include",
                headers: { Accept: "application/json" },
              });
              if (orgRes.status === 401) return { kind: "logged_out" as const };
              if (!orgRes.ok) return { kind: "unknown" as const };
              const orgs = (await orgRes.json()) as Array<{ uuid?: string }>;
              const orgId = Array.isArray(orgs) ? orgs[0]?.uuid : undefined;
              if (!orgId) return { kind: "logged_out" as const };
              try {
                const usageRes = await fetch(
                  `https://claude.ai/api/organizations/${encodeURIComponent(orgId)}/usage`,
                  { credentials: "include", headers: { Accept: "application/json" } },
                );
                const usage = usageRes.ok ? await usageRes.json().catch(() => null) : null;
                return { kind: "connected" as const, usage, orgCount: orgs.length };
              } catch {
                return { kind: "connected" as const, usage: null, orgCount: orgs.length };
              }
            } catch {
              return { kind: "unknown" as const };
            }
          },
        });
        const r = results?.[0]?.result as typeof outcome | undefined;
        if (r) outcome = r;
      }
    }

    const claudeModels = cachedAvailableModels.filter((m) => m.provider === "claude");
    if (outcome.kind === "logged_out") {
      runtimeTelemetry.push("info", "claude_probe", "logged_out");
      client?.sendQuotaUpdate({
        status: "UNKNOWN",
        auth_status: "LOGGED_OUT",
        remaining_percent: null,
        weekly_remaining_percent: null,
        remaining_requests: null,
        limit_requests: null,
        used_in_window: 0,
        reset_at: null,
        weekly_reset_at: null,
        plan_tier: null,
        active_model: null,
        provider: "claude",
        available_models: null,
        source: "claude_auth_api",
        raw_label: "claude_logged_out",
        updated_at: new Date().toISOString(),
      });
      return;
    }

    if (outcome.kind === "connected") {
      const parsed = outcome.usage ? parseClaudeUsagePayload(outcome.usage) : null;
      if (parsed) {
        runtimeTelemetry.push(
          "info",
          "claude_probe",
          `connected 5h=${parsed.session_remaining_percent ?? "n/a"}% wk=${parsed.weekly_remaining_percent ?? "n/a"}%`,
        );
        client?.sendQuotaUpdate({
          status:
            parsed.session_remaining_percent !== null &&
            parsed.session_remaining_percent <= 0
              ? "EXHAUSTED"
              : parsed.session_remaining_percent !== null &&
                  parsed.session_remaining_percent <= 20
                ? "LOW"
                : "OK",
          auth_status: "CONNECTED",
          remaining_percent: parsed.session_remaining_percent,
          weekly_remaining_percent: parsed.weekly_remaining_percent,
          remaining_requests: null,
          limit_requests: null,
          used_in_window: 0,
          reset_at: parsed.session_reset_at,
          weekly_reset_at: parsed.weekly_reset_at,
          plan_tier: null,
          active_model: null,
          provider: "claude",
          available_models: claudeModels.length > 0 ? claudeModels : null,
          source: parsed.source,
          raw_label: "claude_usage_api",
          updated_at: new Date().toISOString(),
        });
      } else {
        runtimeTelemetry.push("info", "claude_probe", "connected (org verified)");
        client?.sendQuotaUpdate({
          status: "OK",
          auth_status: "CONNECTED",
          remaining_percent: null,
          weekly_remaining_percent: null,
          remaining_requests: null,
          limit_requests: null,
          used_in_window: 0,
          reset_at: null,
          weekly_reset_at: null,
          plan_tier: null,
          active_model: null,
          provider: "claude",
          available_models: claudeModels.length > 0 ? claudeModels : null,
          source: "claude_auth_api",
          raw_label: "claude_connected",
          updated_at: new Date().toISOString(),
        });
      }
    }
  } catch (err) {
    runtimeTelemetry.push("warn", "claude_probe", String(err));
  }
}

async function probeDeepSeekSessionSilent(): Promise<void> {
  try {
    type DsCheckResult = "connected" | "logged_out" | "unknown";
    const interpretDeepSeekJson = (body: unknown, httpStatus: number): DsCheckResult => {
      if (httpStatus === 401) return "logged_out";
      const obj = body as {
        code?: number;
        data?: { id?: string; biz_data?: { id?: string; token?: string } };
      } | null;
      if (obj?.data?.biz_data?.id || obj?.data?.id || obj?.data?.biz_data?.token) {
        return "connected";
      }
      if (typeof obj?.code === "number" && obj.code !== 0) {
        return "logged_out";
      }
      return "unknown";
    };

    let result: DsCheckResult = "unknown";
    let usedBearerToken = false;
    let storedToken = "";
    try {
      const st = await chrome.storage.local.get(["orbit_deepseek_token"]);
      if (typeof st?.orbit_deepseek_token === "string" && st.orbit_deepseek_token.trim().length > 8) {
        storedToken = st.orbit_deepseek_token.trim();
      }
    } catch {
      // ignore
    }

    // 1. Prefer live same-origin DeepSeek tab probe (reads localStorage.userToken -> Authorization: Bearer)
    if (chrome.tabs?.query && chrome.scripting?.executeScript) {
      const tabs = await chrome.tabs.query({ url: "*://chat.deepseek.com/*" });
      const dsTab = tabs.find((t) => typeof t.id === "number");
      if (dsTab && typeof dsTab.id === "number") {
        const execRes = await chrome.scripting.executeScript({
          target: { tabId: dsTab.id },
          func: async () => {
            try {
              let token = "";
              try {
                const raw = localStorage.getItem("userToken") || "";
                if (raw.startsWith("{")) {
                  const parsed = JSON.parse(raw) as { value?: string };
                  if (typeof parsed?.value === "string") token = parsed.value;
                } else if (raw.length > 8) {
                  token = raw.replace(/^"|"$/g, "");
                }
              } catch {
                // ignore storage read error
              }
              const hdrs: Record<string, string> = { Accept: "application/json" };
              if (token) hdrs.Authorization = `Bearer ${token}`;
              const r = await fetch("https://chat.deepseek.com/api/v0/users/current", {
                credentials: "include",
                headers: hdrs,
              });
              const j = await r.json().catch(() => null);
              return { status: r.status, body: j, token };
            } catch {
              return { status: 0, body: null, token: "" };
            }
          },
        });
        const payload = execRes?.[0]?.result as { status: number; body: unknown; token?: string } | undefined;
        if (payload) {
          if (payload.token && payload.token.length > 8) {
            usedBearerToken = true;
            storedToken = payload.token;
            void chrome.storage.local.set({ orbit_deepseek_token: payload.token }).catch(() => {});
          }
          result = interpretDeepSeekJson(payload.body, payload.status);
          if (result === "logged_out" && !payload.token) {
            // Confirmed no userToken in live chat.deepseek.com tab localStorage
            void chrome.storage.local.remove(["orbit_deepseek_token"]).catch(() => {});
          }
        }
      }
    }

    // 2. Service Worker fallback: ONLY send a definitive logged_out if we actually validated a Bearer token!
    // DeepSeek authenticates /api/v0/users/current via localStorage Bearer JWT, so a bare cookie-only 401
    // from the Service Worker must NOT falsely mark a logged-in profile as logged_out!
    if (result === "unknown") {
      try {
        const hdrs: Record<string, string> = { Accept: "application/json" };
        if (storedToken) {
          hdrs.Authorization = `Bearer ${storedToken}`;
          usedBearerToken = true;
        }
        const res = await fetch("https://chat.deepseek.com/api/v0/users/current", {
          credentials: "include",
          headers: hdrs,
        });
        const ct = (res.headers.get("content-type") || "").toLowerCase();
        if (res.status === 401) {
          if (usedBearerToken) {
            result = "logged_out";
            void chrome.storage.local.remove(["orbit_deepseek_token"]).catch(() => {});
          }
        } else if (ct.includes("json")) {
          const json = await res.json().catch(() => null);
          const parsedRes = interpretDeepSeekJson(json, res.status);
          if (parsedRes === "connected" || usedBearerToken) {
            result = parsedRes;
          }
        }
      } catch {
        // offline or SW fetch blocked
      }
    }

    const dsModels = cachedAvailableModels.filter((m) => m.provider === "deepseek");
    if (result === "connected") {
      runtimeTelemetry.push("info", "deepseek_probe", "connected");
      client?.sendQuotaUpdate({
        status: "OK",
        auth_status: "CONNECTED",
        remaining_percent: null,
        weekly_remaining_percent: null,
        remaining_requests: null,
        limit_requests: null,
        used_in_window: 0,
        reset_at: null,
        weekly_reset_at: null,
        plan_tier: null,
        active_model: null,
        provider: "deepseek",
        available_models: dsModels.length > 0 ? dsModels : null,
        source: "deepseek_auth_api",
        raw_label: "deepseek_connected",
        updated_at: new Date().toISOString(),
      });
    } else if (result === "logged_out") {
      runtimeTelemetry.push("info", "deepseek_probe", "logged_out");
      client?.sendQuotaUpdate({
        status: "UNKNOWN",
        auth_status: "LOGGED_OUT",
        remaining_percent: null,
        weekly_remaining_percent: null,
        remaining_requests: null,
        limit_requests: null,
        used_in_window: 0,
        reset_at: null,
        weekly_reset_at: null,
        plan_tier: null,
        active_model: null,
        provider: "deepseek",
        available_models: null,
        source: "deepseek_auth_api",
        raw_label: "deepseek_logged_out",
        updated_at: new Date().toISOString(),
      });
    }
  } catch (err) {
    runtimeTelemetry.push("warn", "deepseek_probe", String(err));
  }
}

function emitDiscoveredCatalogPerProvider(): void {
  if (!client || cachedAvailableModels.length === 0) return;
  const byProv = new Map<string, DiscoveredModel[]>();
  for (const m of cachedAvailableModels) {
    const prov = m.provider || "gemini";
    const list = byProv.get(prov) ?? [];
    list.push(m);
    byProv.set(prov, list);
  }
  const nowIso = new Date().toISOString();
  for (const [prov, models] of byProv.entries()) {
    const selectedModel = models.find((m) => m.selected)?.name ?? null;
    client.sendQuotaUpdate({
      status: "OK",
      remaining_percent: null,
      remaining_requests: null,
      limit_requests: null,
      used_in_window: 0,
      reset_at: null,
      plan_tier: null,
      active_model: selectedModel,
      provider: prov,
      available_models: models,
      source: "dom_clean",
      raw_label: `model_catalog:${prov}`,
      updated_at: nowIso,
    });
  }
}

async function checkDiskVersionAndReloadIfStale(): Promise<boolean> {
  if (typeof chrome === "undefined" || !chrome.runtime?.getURL || !chrome.runtime?.reload) {
    return false;
  }
  try {
    const resp = await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" });
    if (!resp.ok) return false;
    const diskManifest = (await resp.json()) as { version?: string };
    const diskVer = diskManifest?.version?.trim();
    if (!diskVer || diskVer === EXTENSION_VERSION) {
      return false;
    }
    const stored = await chrome.storage.local.get(["last_self_reload_at"]);
    const lastAt = typeof stored.last_self_reload_at === "number" ? stored.last_self_reload_at : 0;
    if (Date.now() - lastAt < 30_000) {
      return false;
    }
    await chrome.storage.local.set({ last_self_reload_at: Date.now() });
    chrome.runtime.reload();
    return true;
  } catch {
    return false;
  }
}

declare const __ORBIT_BUNDLE_NONCE__: string | undefined;

function getCompiledBundleNonce(): string | undefined {
  try {
    if (typeof __ORBIT_BUNDLE_NONCE__ === "string" && __ORBIT_BUNDLE_NONCE__.trim().length > 0) {
      return __ORBIT_BUNDLE_NONCE__.trim();
    }
  } catch {
    // undefined in non-bundled unit test runs
  }
  return undefined;
}

async function resolveProfileDir(): Promise<string> {
  const stored = await chrome.storage.local.get(["profile_dir"]);
  if (typeof stored.profile_dir === "string" && stored.profile_dir.trim().length > 0) {
    return stored.profile_dir;
  }
  return "Profile 1";
}

let activeSelectedModel: string | null = null;
let activeGeminiMode: "chat" | "task" = "chat";
let activeZeroDomMode = true;
let lastSyncDiag = "init";
const syncingModelTabs = new Set<number>();
const syncedTabModel = new Map<number, string>();
const autoSyncAttempts = new Map<number, number>();
const tabCatalogScanned = new Set<number>();
let cachedAvailableModels: DiscoveredModel[] = [];

function clearStaleJobWaitDiag(): void {
  if (
    client?.getActiveJobId() === null &&
    (lastSyncDiag.startsWith("job_wait(") || lastSyncDiag.startsWith("[MODEL] "))
  ) {
    lastSyncDiag = "idle_clean";
  }
}

function mergeDiscoveredModels(
  incoming?: DiscoveredModel[] | null,
  activeLabel?: string | null
): DiscoveredModel[] {
  const byKey = new Map<string, DiscoveredModel>();
  for (const m of cachedAvailableModels) {
    byKey.set(m.id || `${m.provider}:${m.name.toLowerCase()}`, { ...m });
  }
  const hasFullIncoming = Array.isArray(incoming) && incoming.length >= 2;
  if (hasFullIncoming && Array.isArray(incoming)) {
    const incomingProv = incoming[0]?.provider || "gemini";
    for (const entry of byKey.values()) {
      if (entry.provider === incomingProv) {
        entry.selected = false;
      }
    }
  }
  if (Array.isArray(incoming)) {
    const incomingProv = incoming[0]?.provider || "gemini";
    const incomingHasVersionedClaude =
      incomingProv === "claude" && incoming.some((m) => /\b(sonnet|opus|haiku|fable)\s+\d+\.\d+/i.test(m.name || ""));
    if (incomingHasVersionedClaude) {
      for (const [k, v] of Array.from(byKey.entries())) {
        if (
          v.provider === "claude" &&
          (k === "claude:sonnet-4" ||
            k === "claude:opus-4" ||
            k === "claude:haiku" ||
            /\(opens in new tab\)|more models|^effort$|for complex work/i.test(v.name || ""))
        ) {
          byKey.delete(k);
        }
      }
    }
    for (const m of incoming) {
      if (!m || !m.name) continue;
      if (
        m.provider === "claude" &&
        /\(opens in new tab\)|more models|^effort$|for complex work/i.test(m.name)
      ) {
        continue;
      }
      const key = m.id || `${m.provider || "gemini"}:${m.name.toLowerCase()}`;
      const prev = byKey.get(key);
      // If passive single-model probe arrives, update name/selected without erasing previously scanned catalog siblings!
      byKey.set(key, {
        ...prev,
        ...m,
        subtitle: m.subtitle ?? prev?.subtitle ?? null,
        supports_effort: hasFullIncoming ? m.supports_effort : (m.supports_effort || Boolean(prev?.supports_effort)),
        efforts: m.efforts?.length
          ? m.efforts
          : (hasFullIncoming && !m.supports_effort ? [] : (prev?.efforts ?? [])),
        aliases: m.aliases?.length ? m.aliases : (prev?.aliases ?? []),
      });
    }
  }
  if (activeLabel) {
    const cleanAct = activeLabel.toLowerCase();
    const targetProv = Array.isArray(incoming) && incoming[0]?.provider ? incoming[0].provider : null;
    for (const entry of byKey.values()) {
      if (targetProv && entry.provider !== targetProv) continue;
      if (hasFullIncoming && incoming!.some((m) => m.selected)) break;
      const matchName = entry.name.toLowerCase();
      entry.selected =
        cleanAct.includes(matchName) ||
        entry.aliases.some((a) => cleanAct.includes(a.toLowerCase()));
    }
  }
  cachedAvailableModels = Array.from(byKey.values());
  return cachedAvailableModels;
}

async function scanOpenProviderTabs(openGeminiMenu = false): Promise<void> {
  if (!chrome.tabs?.query) return;
  const patterns = [
    "*://gemini.google.com/*",
    "*://claude.ai/*",
    "*://chat.deepseek.com/*",
  ];
  const seenTabIds = new Set<number>();
  const scannedProviders = new Set<string>();
  for (const pat of patterns) {
    let tabs: chrome.tabs.Tab[] = [];
    try {
      tabs = await chrome.tabs.query({ url: pat });
    } catch {
      continue;
    }
    for (const t of tabs) {
      const tid = t.id;
      const u = (t.url ?? (t as { pendingUrl?: string }).pendingUrl ?? "").toLowerCase();
      if (typeof tid !== "number" || seenTabIds.has(tid) || u.includes("/usage")) continue;
      const prov = detectProviderFromUrl(u);
      if (scannedProviders.has(prov)) continue;
      seenTabIds.add(tid);
      try {
        const shouldOpenMenu = prov === "gemini" ? openGeminiMenu : false;
        let dRes = (await chrome.tabs
          .sendMessage(tid, { type: "DISCOVER_MODELS", open_menu: shouldOpenMenu })
          .catch(() => undefined)) as
          | { models?: DiscoveredModel[]; active_model?: string | null }
          | undefined;
        // Inject content.js passively if tab was already open before extension load/reload
        if ((!dRes || !Array.isArray(dRes.models)) && chrome.scripting?.executeScript && t.status === "complete") {
          try {
            await chrome.scripting.executeScript({
              target: { tabId: tid },
              files: ["dist/content.js"],
            });
            await new Promise((r) => setTimeout(r, 150));
            dRes = (await chrome.tabs
              .sendMessage(tid, { type: "DISCOVER_MODELS", open_menu: shouldOpenMenu })
              .catch(() => undefined)) as typeof dRes;
          } catch {
            // ignore injection failure on protected tabs
          }
        }
        if (Array.isArray(dRes?.models) && dRes.models.length > 0) {
          mergeDiscoveredModels(dRes.models, dRes.active_model);
          scannedProviders.add(prov);
          tabCatalogScanned.add(tid);
        }
      } catch {
        // ignore transient unloaded tab
      }
    }
  }
}

function inferQuotaProvider(q: QuotaInfo, fallbackProvider = "gemini"): string {
  const src = (q.source || "").toLowerCase();
  const lbl = (q.raw_label || "").toLowerCase();
  if (src.includes("claude") || lbl.includes("claude")) return "claude";
  if (src.includes("deepseek") || lbl.includes("deepseek")) return "deepseek";
  if (src.includes("gemini") || src === "zero_dom_probe" || lbl.includes("zero_dom")) return "gemini";
  const inferred = inferProviderFromModel(q.active_model);
  if (inferred) return inferred;
  return fallbackProvider;
}

function enrichQuotaWithCatalog(q: QuotaInfo, fallbackProvider = "gemini"): QuotaInfo {
  const merged = mergeDiscoveredModels(q.available_models, q.active_model);
  const effectiveProvider = q.provider || inferQuotaProvider(q, fallbackProvider);
  q.provider = effectiveProvider;
  // Strictly isolate available_models inside this QuotaInfo to the same provider so
  // Gemini/Claude/DeepSeek models can never cross-pollinate into the wrong provider card!
  const scoped = merged.filter((m) => (m.provider || "gemini") === effectiveProvider);
  if (scoped.length > 0) {
    q.available_models = scoped;
  } else {
    q.available_models = null;
  }
  return q;
}

async function findGeminiTabId(): Promise<{
  tabId: number | null;
  totalTabs: number;
  sampleUrl: string;
}> {
  // CRITICAL ISOLATION RULE: sync/model-clicking mutations ONLY target OrbitAgents' dedicated workerTabId!
  // NEVER query or hijack the user's personal browser windows/tabs (e.g. Hav Alk's main tab).
  const existingTid = lifecycle?.getWorkerTabId() ?? null;
  if (existingTid !== null && chrome.tabs?.get) {
    try {
      const tab = await chrome.tabs.get(existingTid);
      if ((tab.url ?? "").includes("gemini.google.com")) {
        return { tabId: existingTid, totalTabs: 1, sampleUrl: (tab.url ?? "").slice(0, 48) };
      }
      return { tabId: null, totalTabs: 1, sampleUrl: (tab.url ?? "").slice(0, 48) };
    } catch {
      return { tabId: null, totalTabs: 0, sampleUrl: "worker_tab_missing" };
    }
  }
  return { tabId: null, totalTabs: 0, sampleUrl: "no_worker_tab" };
}

async function ensureGeminiTabSynced(force = false): Promise<void> {
  // Never overwrite a BUSY slot's per-job model, and never disturb idle slots in Zero-DOM mode!
  if (!force && client?.getState() === "BUSY") {
    return;
  }
  if (activeZeroDomMode || (lifecycle?.getWorkerTabId() ?? null) === null) {
    return;
  }
  const model = activeSelectedModel?.trim();
  if (!model) {
    lastSyncDiag = "no_selected_model";
    return;
  }
  const modelProv = inferProviderFromModel(model);
  if (modelProv && modelProv !== "gemini") {
    return;
  }
  const { tabId, totalTabs, sampleUrl } = await findGeminiTabId();
  if (tabId === null) {
    lastSyncDiag = `no_gemini_tab(total=${totalTabs},sample=${sampleUrl})`;
    return;
  }
  if (!force) {
    if (syncedTabModel.get(tabId) === model) return;
    if ((autoSyncAttempts.get(tabId) ?? 0) >= 2) return;
  }
  await syncModelToGeminiTab(tabId, model);
}

async function syncModelToGeminiTab(tabId: number, model: string): Promise<void> {
  const cleanModel = model.trim();
  if (!cleanModel || syncingModelTabs.has(tabId)) return;
  syncingModelTabs.add(tabId);
  autoSyncAttempts.set(tabId, (autoSyncAttempts.get(tabId) ?? 0) + 1);
  lastSyncDiag = `syncing_tab=${tabId}`;
  try {
    if (chrome.tabs?.get) {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (!(tab.url ?? "").includes("gemini.google.com")) {
          lastSyncDiag = `not_gemini_url=${(tab.url ?? "").slice(0, 48)}`;
          return;
        }
      } catch {
        lastSyncDiag = `tabs_get_err=${tabId}`;
        return;
      }
    }

    const deadline = Date.now() + 45_000;
    let contentReady = false;
    let injectedOnce = false;
    while (Date.now() < deadline) {
      try {
        const health = (await chrome.tabs.sendMessage(tabId, {
          type: "CHECK_DOM_HEALTH",
        })) as { ok?: boolean } | undefined;
        const quotaRes = (await chrome.tabs.sendMessage(tabId, {
          type: "GET_QUOTA_METRICS",
        })) as { quota?: QuotaInfo } | undefined;
        if (health?.ok && quotaRes?.quota?.active_model) {
          contentReady = true;
          break;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!injectedOnce && msg.includes("Receiving end does not exist") && chrome.scripting?.executeScript) {
          injectedOnce = true;
          try {
            await chrome.scripting.executeScript({
              target: { tabId },
              files: ["dist/content.js"],
            });
          } catch {
            // ignore injection failure
          }
        }
      }
      await new Promise((r) => setTimeout(r, 400));
    }

    if (!contentReady) {
      await new Promise((r) => setTimeout(r, 600));
    }
    if (client?.getState() === "BUSY" || client?.getActiveJobId() !== null) {
      return;
    }

    let setRes: {
      ok?: boolean;
      diag?: string;
      active_model?: string | null;
      downgraded_to_auto?: boolean;
      fallback_reason?: string | null;
      discovered_models?: DiscoveredModel[];
    } | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (client?.getState() === "BUSY" || client?.getActiveJobId() !== null) {
        return;
      }
      setRes = (await chrome.tabs
        .sendMessage(tabId, {
          type: "SET_MODEL",
          model: cleanModel,
          gemini_mode: activeGeminiMode,
        })
        .catch(() => undefined)) as typeof setRes;
      if (setRes?.ok) {
        syncedTabModel.set(tabId, setRes.downgraded_to_auto ? "Auto" : cleanModel);
        break;
      }
      if (attempt < 1) {
        await new Promise((r) => setTimeout(r, 1_500));
      }
    }

    if (Array.isArray(setRes?.discovered_models) && setRes.discovered_models.length > 0) {
      mergeDiscoveredModels(setRes.discovered_models, setRes.active_model);
      tabCatalogScanned.add(tabId);
    } else if (!tabCatalogScanned.has(tabId) && client?.getState() !== "BUSY") {
      // One-time lightweight menu scan on a healthy non-BUSY tab discovers all live accessible models (e.g. Helium, Neon)
      tabCatalogScanned.add(tabId);
      try {
        const dRes = (await chrome.tabs.sendMessage(tabId, {
          type: "DISCOVER_MODELS",
          open_menu: true,
        })) as { models?: DiscoveredModel[]; active_model?: string | null } | undefined;
        if (Array.isArray(dRes?.models) && dRes.models.length > 0) {
          mergeDiscoveredModels(dRes.models, dRes.active_model);
        }
      } catch {
        // ignore passive discovery errors
      }
    }

    await new Promise((r) => setTimeout(r, 300));
    lastSyncDiag = ("model_sync:" + (setRes?.diag ?? "no_response")).slice(0, 380);
    const q: QuotaInfo = (await queryTabQuota(tabId)) ?? {
      status: "OK",
      remaining_percent: null,
      remaining_requests: null,
      limit_requests: null,
      used_in_window: 0,
      reset_at: null,
      plan_tier: null,
      active_model: setRes?.active_model ?? null,
      provider: "gemini",
      available_models: null,
      source: "dom_clean",
      raw_label: null,
      updated_at: new Date().toISOString(),
    };
    enrichQuotaWithCatalog(q, "gemini");
    if (setRes?.downgraded_to_auto) {
      q.active_model = "Auto";
      if (
        setRes.fallback_reason === "locked_or_quota_exhausted" ||
        setRes.fallback_reason === "forced_to_auto_by_gemini"
      ) {
        q.status = "EXHAUSTED";
        q.remaining_percent = 0;
      }
      q.raw_label = `auto_fallback:${setRes.fallback_reason ?? "downgraded"}|${lastSyncDiag}`.slice(0, 380);
    } else {
      q.raw_label = lastSyncDiag;
    }
    client?.sendQuotaUpdate(q);
  } catch (err) {
    lastSyncDiag = ("sync_err:" + (err instanceof Error ? err.message : String(err))).slice(0, 380);
  } finally {
    syncingModelTabs.delete(tabId);
  }
}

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

let usageProbeInFlight: Promise<QuotaInfo | null> | null = null;

async function readUsageQuotaFromTabId(tabId: number): Promise<QuotaInfo | null> {
  // Prefer direct executeScript text read so it works immediately even if content script isn't mounted on /usage
  if (chrome.scripting?.executeScript) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => document.body?.innerText || document.body?.textContent || "",
      });
      const bodyText = typeof results?.[0]?.result === "string" ? results[0].result : "";
      const parsed = parseUsagePageText(bodyText, null);
      if (parsed) return parsed;
    } catch {
      // fall through to content-script message
    }
  }
  try {
    const res = (await chrome.tabs.sendMessage(tabId, {
      type: "GET_QUOTA_METRICS",
    })) as { quota?: QuotaInfo } | undefined;
    if (res?.quota && res.quota.source === "gemini_usage_page") {
      return res.quota;
    }
  } catch {
    // ignore
  }
  return null;
}

async function probeRealGeminiUsagePage(allowOpenTempTab: boolean): Promise<QuotaInfo | null> {
  if (usageProbeInFlight) return usageProbeInFlight;
  const run = async (): Promise<QuotaInfo | null> => {
    if (!chrome.tabs?.query) return null;
    // 1. Check if the user ALREADY has a https://gemini.google.com/usage tab open (read in-place, NEVER close it!)
    try {
      const usageTabs = await chrome.tabs.query({ url: "*://gemini.google.com/usage*" });
      for (const ut of usageTabs) {
        if (typeof ut.id !== "number") continue;
        const parsed = await readUsageQuotaFromTabId(ut.id);
        if (parsed) return parsed;
      }
    } catch {
      // ignore query failure
    }

    // 2. On explicit Refresh Quota (and when NOT BUSY), briefly open a quiet background tab to /usage
    // STRICTLY inside OrbitAgents' own dedicated workerWindowId (NEVER pollute user's personal Chrome window!).
    const workerWinId = lifecycle?.getWorkerWindowId() ?? null;
    if (!allowOpenTempTab || !chrome.tabs?.create || !chrome.tabs?.remove || workerWinId === null) {
      return null;
    }
    let tempTabId: number | null = null;
    try {
      const created = await chrome.tabs.create({
        url: "https://gemini.google.com/usage",
        active: false,
        windowId: workerWinId,
      });
      tempTabId = typeof created.id === "number" ? created.id : null;
      if (tempTabId === null) return null;

      const deadline = Date.now() + 14_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 700));
        try {
          const info = await chrome.tabs.get(tempTabId);
          const u = info.url ?? "";
          if (u.includes("accounts.google.com")) {
            return null;
          }
          if (info.status === "complete") {
            const parsed = await readUsageQuotaFromTabId(tempTabId);
            if (parsed) return parsed;
          }
        } catch {
          break;
        }
      }
      return null;
    } catch {
      return null;
    } finally {
      if (tempTabId !== null) {
        try {
          await chrome.tabs.remove(tempTabId);
        } catch {
          // ignore
        }
      }
    }
  };
  usageProbeInFlight = run().finally(() => {
    usageProbeInFlight = null;
  });
  return usageProbeInFlight;
}

async function queryTabQuota(tabId: number | null): Promise<QuotaInfo | null> {
  // Always prefer an already-open https://gemini.google.com/usage tab for exact Google usage limits
  const existingUsage = await probeRealGeminiUsagePage(false);
  if (existingUsage) return existingUsage;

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
    return res?.quota ? enrichQuotaWithCatalog(res.quota, "gemini") : null;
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
      // Do NOT fire unawaited SET_MODEL right after WAKE_TAB — DISPATCH_JOB immediately follows
      // and calls selectModelDetailed() synchronously inside EXECUTE_JOB (avoiding menu click races!).
      break;
    case "DISPATCH_JOB":
      if (!cmd.selected_model && activeSelectedModel) {
        cmd.selected_model = activeSelectedModel;
      }
      if (typeof cmd.zero_dom_mode === "boolean") {
        activeZeroDomMode = cmd.zero_dom_mode;
        lifecycle.setZeroDomMode(cmd.zero_dom_mode);
      } else {
        cmd.zero_dom_mode = activeZeroDomMode;
      }
      if (cmd.selected_model && lifecycle.getWorkerTabId() !== null) {
        syncedTabModel.set(lifecycle.getWorkerTabId()!, cmd.selected_model);
      }
      if (!cmd.gemini_mode) {
        cmd.gemini_mode = activeGeminiMode;
      }
      await lifecycle.dispatchJob(cmd);
      clearStaleJobWaitDiag();
      break;
    case "FOLLOWUP_PROMPT":
      await lifecycle.sendFollowupPrompt(cmd);
      clearStaleJobWaitDiag();
      break;
    case "CANCEL_JOB":
      lastSyncDiag = "cancelled";
      await lifecycle.cancelJob(cmd.job_id);
      break;
    case "DISCOVER_MODELS": {
      const isBusy = client?.getState() === "BUSY";
      if (!isBusy) {
        await scanOpenProviderTabs(true);
        await Promise.allSettled([probeClaudeUsageSilent(), probeDeepSeekSessionSilent()]);
      }
      emitDiscoveredCatalogPerProvider();
      const q = await queryTabQuota(lifecycle.getWorkerTabId());
      if (q) {
        enrichQuotaWithCatalog(q, q.provider ?? "gemini");
        client?.sendQuotaUpdate(q);
      } else if (cachedAvailableModels.length === 0) {
        const zdQuota = await lifecycle.probeQuotaZeroDom();
        if (zdQuota) {
          enrichQuotaWithCatalog(zdQuota, "gemini");
          client?.sendQuotaUpdate(zdQuota);
        }
      }
      break;
    }
    case "SET_MODEL": {
      activeSelectedModel = cmd.model;
      if (cmd.gemini_mode === "chat" || cmd.gemini_mode === "task") {
        activeGeminiMode = cmd.gemini_mode;
      }
      if (typeof cmd.zero_dom_mode === "boolean") {
        activeZeroDomMode = cmd.zero_dom_mode;
        lifecycle.setZeroDomMode(cmd.zero_dom_mode);
      }
      syncedTabModel.clear();
      autoSyncAttempts.clear();
      // Sync ONLY when a dedicated worker tab is already open in Native Tab mode AND slot is idle;
      // never race against an active job with its own per-task model_override!
      if (!activeZeroDomMode && lifecycle.getWorkerTabId() !== null && client?.getState() !== "BUSY" && client?.getActiveJobId() === null) {
        await ensureGeminiTabSynced(true);
      }
      break;
    }
    case "RECYCLE_TAB":
      lastSyncDiag = "";
      await lifecycle.recycleTab(cmd.mode);
      // Do NOT fire delayed background SET_MODEL after RECYCLE_TAB — avoids racing with the next DISPATCH_JOB!
      break;
    case "HIBERNATE_TAB":
      lastSyncDiag = "";
      await lifecycle.hibernateTab();
      break;
    case "RELOAD_EXTENSION":
      try {
        chrome.runtime.reload();
      } catch {
        // ignore if unavailable in mock environment
      }
      break;
    case "PROBE_QUOTA": {
      const isBusy = client?.getState() === "BUSY";
      const allowOpenTab = cmd.allow_open_tab === true && !isBusy;
      if (!isBusy) {
        await scanOpenProviderTabs(false);
        await Promise.allSettled([probeClaudeUsageSilent(), probeDeepSeekSessionSilent()]);
      }
      emitDiscoveredCatalogPerProvider();
      const quota =
        (await probeRealGeminiUsagePage(allowOpenTab)) ??
        (await queryTabQuota(lifecycle.getWorkerTabId())) ??
        (await lifecycle.probeQuotaZeroDom());
      if (quota) {
        enrichQuotaWithCatalog(quota, quota.provider ?? "gemini");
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
  if (await checkDiskVersionAndReloadIfStale()) return;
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
  const bundleNonce = getCompiledBundleNonce();
  client = new NativeClient({
    profileDir,
    bundleNonce,
    connectNative: (name) => chrome.runtime.connectNative(name),
    onRegistered: async (ack) => {
      if (await checkDiskVersionAndReloadIfStale()) return;
      lastSyncDiag = `ack:${ack.selected_model ?? "null"}`;
      if (ack.selected_model) {
        activeSelectedModel = ack.selected_model;
      }
      if (ack.gemini_mode === "chat" || ack.gemini_mode === "task") {
        activeGeminiMode = ack.gemini_mode;
      }
      if (typeof ack.zero_dom_mode === "boolean") {
        activeZeroDomMode = ack.zero_dom_mode;
        lifecycle?.setZeroDomMode(ack.zero_dom_mode);
      }
      try {
        await applyProfileProxy(ack.proxy_url);
      } catch {
        // ignore proxy configuration error
      }
      if (typeof ack.asset_diet_enabled === "boolean") {
        try {
          await applyAssetDiet(ack.asset_diet_enabled);
        } catch {
          // ignore asset diet toggle error
        }
      }
      setTimeout(() => {
        if (client?.getState() !== "BUSY") {
          void (async () => {
            // Reconcile & collapse any orphaned duplicate [OrbitWorker] tabs/windows on startup/reload!
            await lifecycle?.reconcileWorkerTabs();
            await scanOpenProviderTabs(false);
            await Promise.allSettled([probeClaudeUsageSilent(), probeDeepSeekSessionSilent()]);
            const zdQuota = await lifecycle?.probeQuotaZeroDom();
            if (zdQuota) {
              enrichQuotaWithCatalog(zdQuota, "gemini");
              client?.sendQuotaUpdate(zdQuota);
            }
            if (cachedAvailableModels.length > 0) {
              emitDiscoveredCatalogPerProvider();
              void client?.emitHeartbeat();
            }
          })();
        }
      }, 1_200);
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
    getQuota: async () => {
      clearStaleJobWaitDiag();
      const curState = client?.getState();
      // Skip expensive tabs.query + DOM quota scan while HIBERNATED or BUSY (eliminates 10s heartbeat overhead)
      if (curState !== "HIBERNATED" && curState !== "BUSY") {
        const q = await queryTabQuota(lifecycle?.getWorkerTabId() ?? null);
        if (q) {
          enrichQuotaWithCatalog(q, "gemini");
          if (!q.raw_label) {
            q.raw_label = lastSyncDiag.slice(0, 380);
          }
          return q;
        }
      }
      const gemCached = cachedAvailableModels.filter((m) => (m.provider || "gemini") === "gemini");
      const fallback: QuotaInfo = {
        status: "OK",
        remaining_percent: null,
        remaining_requests: null,
        limit_requests: null,
        used_in_window: 0,
        reset_at: null,
        plan_tier: null,
        active_model: null,
        provider: "gemini",
        available_models: gemCached.length > 0 ? gemCached : null,
        source: "dom_clean",
        raw_label: lastSyncDiag.slice(0, 380),
        updated_at: new Date().toISOString(),
      };
      return fallback;
    },
  });

  lifecycle = new TabLifecycleController(client, chrome.tabs, chrome.windows);
  // Immediately reconcile & adopt any pre-existing [OrbitWorker] tab (e.g. launched by daemon or
  // surviving MV3 Service Worker sleep) and close orphaned duplicate [OrbitWorker] windows.
  void lifecycle.reconcileWorkerTabs();

  chrome.tabs.onRemoved.addListener((closedTabId) => {
    syncedTabModel.delete(closedTabId);
    autoSyncAttempts.delete(closedTabId);
    tabCatalogScanned.delete(closedTabId);
    lifecycle?.handleTabRemoved(closedTabId);
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    const candidateUrl = changeInfo.url ?? tab.url;
    if (
      candidateUrl &&
      (candidateUrl.includes("/bind-profile?") || candidateUrl.includes("subagents_profile="))
    ) {
      void tryBindProfileFromUrl(candidateUrl);
    }
    if (changeInfo.status === "loading") {
      syncedTabModel.delete(tabId);
      autoSyncAttempts.delete(tabId);
    }
    const fullUrl = tab.url ?? candidateUrl ?? "";
    if (changeInfo.status === "complete" && fullUrl.includes("gemini.google.com/usage")) {
      // Auto-sync real Google Usage Limits whenever a /usage tab finishes loading!
      setTimeout(() => {
        void readUsageQuotaFromTabId(tabId).then((q) => {
          if (q) client?.sendQuotaUpdate(q);
        });
      }, 1_400);
      return;
    }
    if (
      changeInfo.status === "complete" &&
      (fullUrl.includes("claude.ai") || fullUrl.includes("deepseek.com"))
    ) {
      // Automatically discover live logged-in models when user opens or signs into Claude / DeepSeek!
      setTimeout(() => {
        if (client?.getState() !== "BUSY") {
          void scanOpenProviderTabs(false).then(() => {
            if (cachedAvailableModels.length > 0) {
              void client?.emitHeartbeat();
            }
          });
        }
      }, 1_600);
      return;
    }
    if (
      changeInfo.status === "complete" &&
      fullUrl.includes("gemini.google.com") &&
      !fullUrl.includes("/usage") &&
      !lifecycle?.isBusyOrWaking()
    ) {
      if (tabId === lifecycle?.getWorkerTabId()) {
        // Worker tab: DO NOT fire unawaited SET_MODEL here because WAKE_TAB / DISPATCH_JOB
        // manages model selection synchronously inside EXECUTE_JOB (eliminates picker click races!).
      } else {
        // Non-intrusive read-only scan of user's open Gemini tab (never hijack or click user tabs)
        setTimeout(() => {
          if (!lifecycle?.isBusyOrWaking()) {
            void scanOpenProviderTabs(false);
          }
        }, 1_400);
      }
    }
  });

  if (chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener(
      (msg: {
        type?: string;
        diag?: string;
        job_id?: string;
        text_preview?: string;
        thinking_chars?: number;
        total_chars?: number;
        thinking_text?: string;
        thinking_sec?: number;
        status_label?: string;
        delta_offset?: number;
        is_delta?: boolean;
        model?: string;
        header?: string;
        endpoint_url?: string;
      }) => {
        if (msg?.type === "CONTENT_KEEPALIVE") {
          if (typeof msg.diag === "string" && msg.diag.trim()) {
            lastSyncDiag = msg.diag.slice(0, 380);
          }
          client?.ensureConnected();
          void client?.emitHeartbeat();
        } else if (
          msg?.type === "LEARNED_MODEL_HEADER" &&
          typeof msg.model === "string" &&
          typeof msg.header === "string"
        ) {
          lastSyncDiag = `zero_dom_learned:${msg.model}`;
          void lifecycle?.recordLearnedModelHeader(msg.model, msg.header, msg.endpoint_url);
          client?.sendQuotaUpdate({
            status: "OK",
            remaining_percent: null,
            remaining_requests: null,
            limit_requests: null,
            used_in_window: 0,
            reset_at: null,
            plan_tier: null,
            active_model: msg.model,
            source: "zero_dom_header",
            raw_label: `zero_dom_learned:${msg.model}`,
            learned_model_header: msg.header,
            learned_model_endpoint: msg.endpoint_url ?? null,
            updated_at: new Date().toISOString(),
          });
        } else if (msg?.type === "STREAM_PROGRESS" && typeof msg.job_id === "string") {
          client?.sendStreamProgress(
            msg.job_id,
            typeof msg.text_preview === "string" ? msg.text_preview.slice(0, 60000) : "",
            typeof msg.thinking_chars === "number" ? msg.thinking_chars : 0,
            typeof msg.total_chars === "number" ? msg.total_chars : 0,
            typeof msg.thinking_text === "string" ? msg.thinking_text.slice(0, 1200) : undefined,
            typeof msg.thinking_sec === "number" ? msg.thinking_sec : undefined,
            typeof msg.status_label === "string"
              ? msg.status_label.slice(0, msg.status_label.startsWith("[ZD]") ? 420 : 120)
              : undefined,
            typeof msg.delta_offset === "number" ? msg.delta_offset : undefined,
            msg.is_delta === true
          );
        }
        return false;
      }
    );
  }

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
