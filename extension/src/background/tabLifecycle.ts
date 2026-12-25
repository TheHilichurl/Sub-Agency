import {
  AlertReason,
  DispatchJobCommand,
  DomHealthReport,
  FollowupPromptCommand,
  JobResultKind,
  RecycleMode,
} from "../shared/protocol";
import { buildWorkerPrompt } from "../shared/delimiter";
import { formatContextFilesForPrompt, hasBinaryMediaPayloads } from "../content/injector";
import { NativeClient } from "./nativeClient";
import { normalizeModelKey, ZeroDomClient } from "./zeroDomClient";
import { detectProviderFromUrl, getProviderSpec, ProviderId } from "../shared/provider";

export interface TabLike {
  id?: number;
  windowId?: number;
  status?: string;
  url?: string;
  pendingUrl?: string;
  title?: string;
  active?: boolean;
}

export interface TabsApiLike {
  get(tabId: number): Promise<TabLike>;
  create(props: { url: string; active?: boolean; windowId?: number }): Promise<TabLike>;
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
  get?(windowId: number): Promise<{ id?: number; state?: string; width?: number; height?: number } | undefined>;
  create(props: {
    url: string;
    focused?: boolean;
    width?: number;
    height?: number;
    type?: "normal" | "popup";
  }): Promise<{ id?: number; tabs?: TabLike[] } | undefined>;
  update?(
    windowId: number,
    updateInfo: { focused?: boolean; state?: string; width?: number; height?: number }
  ): Promise<unknown>;
  remove?(windowId: number): Promise<void>;
}

export const ORBIT_WORKER_WINDOW_WIDTH = 1280;
export const ORBIT_WORKER_WINDOW_HEIGHT = 800;

function expectedOriginOf(targetUrl: string): string | undefined {
  try {
    const u = new URL(targetUrl);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

export const ORBIT_WORKER_PARK_URL = "data:text/html,%3Ctitle%3E%5BOrbitWorker%5D%3C/title%3E";

function getOrbitWorkerParkUrl(): string {
  try {
    const getUrl = (globalThis as unknown as { chrome?: typeof chrome }).chrome?.runtime?.getURL;
    if (typeof getUrl === "function") {
      return getUrl("park.html");
    }
  } catch {
    // fallback in unit tests
  }
  return ORBIT_WORKER_PARK_URL;
}

const WORKER_SESSION_STORAGE_KEY = "orbit_worker_tab_state_v1";

/**
 * Unambiguously identifies tabs owned by OrbitAgents' background worker.
 * CRITICAL SAFETY INVARIANT: NEVER matches personal user Chrome tabs (even if they open
 * Gemini, Claude, DeepSeek, or Setup Guide windows) because personal tabs lack the
 * `orbit_worker=1` marker, `[OrbitWorker]` park URL/title, and persisted worker IDs.
 */
export function isOrbitWorkerTab(
  tab: TabLike,
  knownTabId: number | null = null,
  knownWindowId: number | null = null
): boolean {
  const url = (tab.url || tab.pendingUrl || "").trim();
  const urlLow = url.toLowerCase();
  const title = (tab.title || "").trim();
  const titleLow = title.toLowerCase();

  // Never match Setup Guide or OrbitAgents UI tabs
  if (
    urlLow.includes("setup-guide") ||
    urlLow.includes("subagents_profile=") ||
    urlLow.includes("/bind-profile") ||
    titleLow.includes("chrome setup guide") ||
    titleLow.includes("sub-agents_bridge")
  ) {
    return false;
  }

  if (urlLow.includes("orbit_worker=1")) {
    return true;
  }
  if (
    urlLow.startsWith("data:text/html,%3ctitle%3e%5borbitworker%5d") ||
    urlLow.startsWith("data:text/html,<title>[orbitworker]") ||
    (urlLow.startsWith("chrome-extension://") && urlLow.includes("/park.html"))
  ) {
    return true;
  }
  if (title.startsWith("[OrbitWorker]")) {
    return true;
  }
  if (
    knownTabId !== null &&
    typeof tab.id === "number" &&
    tab.id === knownTabId &&
    (knownWindowId === null || tab.windowId === knownWindowId)
  ) {
    // Only trust a persisted tab ID if it still holds a worker-compatible URL (guards against Chrome ID reuse)
    if (
      urlLow === "" ||
      urlLow === "about:blank" ||
      urlLow.startsWith("data:text/html") ||
      urlLow.includes("gemini.google.com") ||
      urlLow.includes("claude.ai") ||
      urlLow.includes("deepseek.com")
    ) {
      return true;
    }
  }
  return false;
}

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
  private wakeInFlight: Promise<void> | null = null;
  private reconcileInFlight: Promise<number | null> | null = null;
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
  private lastExecutedLane: "zero_dom" | "chrome_tab" = "zero_dom";
  private zeroDomConsecutiveTransientErrors = 0;
  private zeroDomCooldownUntil = 0;
  private tabDirtyAfterError = false;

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

  public getWorkerWindowId(): number | null {
    return this.workerWindowId;
  }

  public isBusyOrWaking(): boolean {
    const st = this.client.getState();
    return st === "BUSY" || st === "WAKING" || st === "RECYCLING" || this.wakeInFlight !== null;
  }

  public getAnchorTabId(): number | null {
    return this.anchorTabId;
  }

  private async persistWorkerTabState(): Promise<void> {
    try {
      const storage = (globalThis as unknown as { chrome?: typeof chrome }).chrome?.storage?.session;
      if (storage?.set) {
        await storage.set({
          [WORKER_SESSION_STORAGE_KEY]: {
            workerTabId: this.workerTabId,
            workerWindowId: this.workerWindowId,
          },
        });
      }
    } catch {
      // ignore in mock test environment or when storage.session is unavailable
    }
  }

  private async loadPersistedWorkerTabState(): Promise<{
    workerTabId: number | null;
    workerWindowId: number | null;
  }> {
    try {
      const storage = (globalThis as unknown as { chrome?: typeof chrome }).chrome?.storage?.session;
      if (storage?.get) {
        const res = await storage.get([WORKER_SESSION_STORAGE_KEY]);
        const saved = res?.[WORKER_SESSION_STORAGE_KEY] as
          | { workerTabId?: unknown; workerWindowId?: unknown }
          | undefined;
        if (saved) {
          return {
            workerTabId: typeof saved.workerTabId === "number" ? saved.workerTabId : null,
            workerWindowId: typeof saved.workerWindowId === "number" ? saved.workerWindowId : null,
          };
        }
      }
    } catch {
      // ignore in mock test environment
    }
    return { workerTabId: null, workerWindowId: null };
  }

  /**
   * Enforces the STRICT 1-Window / 1-Tab-Per-Profile invariant across MV3 Service Worker
   * restarts, extension reloads, and Chrome launcher windows:
   * - Adopts an existing `[OrbitWorker]` / `#orbit_worker=1` tab instead of creating a new window.
   * - Closes ALL extra duplicate `[OrbitWorker]` tabs across all windows in this profile
   *   (which automatically closes orphaned duplicate `[OrbitWorker]` windows).
   * - NEVER touches or closes any personal user Chrome tab or window.
   */
  public async reconcileWorkerTabs(preferredOrigin?: string): Promise<number | null> {
    if (this.reconcileInFlight) {
      return this.reconcileInFlight;
    }
    const run = async (): Promise<number | null> => {
      if (!this.tabs.query) {
        return this.workerTabId;
      }
      const persisted = await this.loadPersistedWorkerTabState();
      const knownTabId = this.workerTabId ?? persisted.workerTabId;
      const knownWindowId = this.workerWindowId ?? persisted.workerWindowId;

      let allTabs: TabLike[] = [];
      try {
        allTabs = await this.tabs.query({});
      } catch {
        return this.workerTabId;
      }

      const workerTabs = allTabs.filter(
        (t) =>
          typeof t.id === "number" &&
          isOrbitWorkerTab(t, knownTabId, knownWindowId)
      );

      if (workerTabs.length === 0) {
        // Keep current workerTabId only if it still exists via tabs.get? No — query({}) saw all tabs in this profile.
        if (this.workerTabId !== null && !allTabs.some((t) => t.id === this.workerTabId)) {
          this.workerTabId = null;
          this.workerWindowId = null;
          await this.persistWorkerTabState();
        }
        return this.workerTabId;
      }

      const prefLow = preferredOrigin?.toLowerCase() ?? "";
      const scoreTab = (t: TabLike): number => {
        const u = (t.url || t.pendingUrl || "").toLowerCase();
        let score = 0;
        if (this.workerTabId !== null && t.id === this.workerTabId) score += 100;
        else if (persisted.workerTabId !== null && t.id === persisted.workerTabId) score += 80;
        if (prefLow && u.startsWith(prefLow) && !u.includes("/usage")) score += 50;
        if (!u.startsWith("data:text/html") && u !== "about:blank" && u !== "") score += 20;
        if (t.status === "complete") score += 10;
        if (t.active) score += 5;
        return score;
      };

      workerTabs.sort((a, b) => scoreTab(b) - scoreTab(a));
      const keeper = workerTabs[0];
      const keepId = keeper.id as number;
      this.workerTabId = keepId;
      this.workerWindowId = typeof keeper.windowId === "number" ? keeper.windowId : this.workerWindowId;
      await this.persistWorkerTabState();

      // Close EVERY duplicate [OrbitWorker] tab across ALL windows in this profile
      if (this.tabs.remove) {
        for (const dup of workerTabs.slice(1)) {
          if (typeof dup.id !== "number" || dup.id === keepId) continue;
          if (this.anchorTabId === dup.id) this.anchorTabId = null;
          try {
            await this.tabs.remove(dup.id);
          } catch {
            // ignore already closed
          }
        }
      }

      // Also clean up any stray blank/duplicate tabs inside the keeper's own dedicated worker window
      await this.closeDuplicateWorkerTabs(keepId, preferredOrigin);
      await this.ensureWorkerWindowCanonicalGeometry();
      return keepId;
    };

    this.reconcileInFlight = run().finally(() => {
      this.reconcileInFlight = null;
    });
    return this.reconcileInFlight;
  }

  /**
   * Enforces ONE fixed, easiest-to-read desktop Chrome viewport (1280x800, state="normal")
   * on OrbitAgents' dedicated `[OrbitWorker]` window — even when hidden (`Hide Chrome: ON`)
   * or running in `Zero-DOM` mode — so Gemini/Claude/DeepSeek NEVER switch into narrow
   * mobile/responsive layouts or trigger Chromium Occlusion Throttling.
   * CRITICAL SAFETY INVARIANT: Operates ONLY on `this.workerWindowId` (never personal windows).
   */
  private async ensureWorkerWindowCanonicalGeometry(): Promise<void> {
    if (this.workerWindowId === null || !this.windows?.update) return;
    try {
      if (this.windows.get) {
        const win = await this.windows.get(this.workerWindowId);
        if (!win) return;
        const isNotNormal = typeof win.state === "string" && win.state !== "normal";
        const tooNarrow = typeof win.width === "number" && win.width < 1200;
        const tooShort = typeof win.height === "number" && win.height < 720;
        if (isNotNormal || tooNarrow || tooShort) {
          await this.windows.update(this.workerWindowId, {
            state: "normal",
            width: ORBIT_WORKER_WINDOW_WIDTH,
            height: ORBIT_WORKER_WINDOW_HEIGHT,
            focused: false,
          });
        }
      }
    } catch {
      // ignore if window already closed or API unavailable in mock
    }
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
    try {
      const allTabs = await this.tabs.query({});
      for (const t of allTabs) {
        if (typeof t.id !== "number" || t.id === keepTabId) continue;
        const u = (t.url || t.pendingUrl || "").toLowerCase();
        if (u.includes("setup-guide") || u.includes("subagents_profile=") || u.includes("/bind-profile")) {
          continue;
        }
        // Rule 1: Close ANY orphaned duplicate [OrbitWorker] / #orbit_worker=1 tab across all windows
        // (personal user tabs NEVER match isOrbitWorkerTab!).
        if (isOrbitWorkerTab(t, null, null)) {
          if (this.anchorTabId === t.id) this.anchorTabId = null;
          try {
            await this.tabs.remove(t.id);
          } catch {
            // ignore
          }
          continue;
        }
        // Rule 2: Inside OrbitAgents' own dedicated workerWindowId ONLY, also sweep stray blank/AI tabs.
        // CRITICAL SAFETY RULE: NEVER touch or close non-worker tabs in the user's normal Chrome windows!
        if (this.workerWindowId === null || t.windowId !== this.workerWindowId) continue;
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
    // Serialize concurrent WAKE_TAB / DISPATCH_JOB calls so this profile NEVER opens 2 windows in parallel!
    if (this.wakeInFlight) {
      await this.wakeInFlight.catch(() => {});
      // If the in-flight wake already opened our worker tab on the desired origin and we're just waking idle,
      // no need to spawn or reload again unless targetUrl differs!
      const desiredOrigin = expectedOriginOf(withOrbitWorkerHash(targetUrl));
      if (this.workerTabId !== null && !preserveBusyJobId) {
        try {
          const cur = await this.tabs.get(this.workerTabId);
          const curUrl = cur?.url || cur?.pendingUrl || "";
          if (!desiredOrigin || curUrl.startsWith(desiredOrigin)) {
            this.client.setState("IDLE", null);
            await this.client.emitHeartbeat();
            return;
          }
        } catch {
          this.workerTabId = null;
        }
      }
    }
    const run = this.wakeTabInner(targetUrl, preserveBusyJobId);
    this.wakeInFlight = run.finally(() => {
      if (this.wakeInFlight === run) {
        this.wakeInFlight = null;
      }
    });
    return this.wakeInFlight;
  }

  private async wakeTabInner(targetUrl: string, preserveBusyJobId: string | null = null): Promise<void> {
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
      // FIRST: Reconcile & adopt any existing [OrbitWorker] tab (e.g. launched by daemon or surviving SW sleep!)
      // and close any duplicate [OrbitWorker] tabs BEFORE ever considering windows.create()!
      await this.reconcileWorkerTabs(origin);

      if (this.workerTabId !== null) {
        try {
          const existing = await this.tabs.get(this.workerTabId);
          const curUrl = existing?.url || existing?.pendingUrl || "";
          const onTargetOrigin = Boolean(origin && curUrl.startsWith(origin) && !curUrl.includes("/usage"));
          const onOldConversation = /\/app\/[a-zA-Z0-9_-]{4,}|\/chat\/[a-zA-Z0-9_-]{4,}|\/a\/chat\/s\/[a-zA-Z0-9_-]{4,}/.test(curUrl);
          const targetConvMatch = workerUrl.match(/\/(?:app|chat|a\/chat\/s)\/([a-zA-Z0-9_-]{4,})/);
          const needsSpecificConv = Boolean(targetConvMatch && !curUrl.includes(targetConvMatch[0]));
          if (!onTargetOrigin || onOldConversation || needsSpecificConv) {
            await this.tabs.update(this.workerTabId, { url: workerUrl, active: true });
          } else {
            await this.tabs.update(this.workerTabId, { active: true });
          }
        } catch {
          this.workerTabId = null;
          this.workerWindowId = null;
          await this.persistWorkerTabState();
        }
      }

      if (this.workerTabId === null) {
        // Isolate background automation in its own Chrome window whenever `windows.create` is available
        // so Setup windows & user's personal Gemini/Claude/DeepSeek Chrome windows are NEVER touched!
        if (this.windows) {
          const win = await this.windows.create({
            url: workerUrl,
            type: "normal",
            focused: false,
            width: ORBIT_WORKER_WINDOW_WIDTH,
            height: ORBIT_WORKER_WINDOW_HEIGHT,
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
        await this.persistWorkerTabState();
      }

      if (this.workerTabId !== null) {
        await this.closeDuplicateWorkerTabs(this.workerTabId, origin);
        await this.waitForTabComplete(this.workerTabId, origin, 180_000, preserveBusyJobId);

        const loaded = await this.tabs.get(this.workerTabId);
        if (typeof loaded.windowId === "number") {
          this.workerWindowId = loaded.windowId;
          await this.persistWorkerTabState();
        }
        await this.ensureWorkerWindowCanonicalGeometry();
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
            this.client.sendCritical({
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
        this.client.sendCritical({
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
    let completeSeenAt = 0;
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
        // Once the tab finishes loading, give Chrome's manifest `document_idle` content script
        // a brief 1200ms window to mount naturally before falling back to manual executeScript
        // (avoids racing Chrome and double-injecting content.js into the same tab!).
        if (!injectedContent && msg.includes("Receiving end does not exist")) {
          try {
            const tab = await this.tabs.get(this.workerTabId);
            const scripting = (globalThis as unknown as { chrome?: typeof chrome }).chrome?.scripting;
            if (tab.status === "complete" && scripting?.executeScript) {
              if (completeSeenAt === 0) {
                completeSeenAt = now;
              } else if (now - completeSeenAt >= 1_200) {
                injectedContent = true;
                await scripting.executeScript({
                  target: { tabId: this.workerTabId },
                  files: ["dist/content.js"],
                });
              }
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
          this.client.sendCritical({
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
    await this.reconcileWorkerTabs();
    if (this.workerTabId !== null) {
      const tabId = this.workerTabId;
      try {
        // Strictly update the single worker tab IN-PLACE to the [OrbitWorker] park page
        // (ZERO extra tab creation — Chrome runs with --disable-features=...,BackForwardCache so
        // navigating in-place releases the renderer cleanly without spawning a 2nd tab!).
        await this.tabs.update(tabId, { url: getOrbitWorkerParkUrl() });
        await this.closeDuplicateWorkerTabs(tabId, "https://gemini.google.com");
        await this.ensureWorkerWindowCanonicalGeometry();
      } catch {
        this.workerTabId = null;
        this.workerWindowId = null;
        await this.persistWorkerTabState();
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

  /**
   * Perform a genuine hard navigation/reload to `cleanUrl`.
   * CRITICAL (v4.0.0): When `curTab.url` already shares the same `origin + pathname`
   * (e.g. `https://gemini.google.com/app#orbit_worker=1`), `chrome.tabs.update({ url })`
   * is a 100% NO-OP in Chrome — the stale/broken page stays mounted and `waitForTabComplete`
   * resolves in 0ms! Calling `tabs.reload(tabId)` and waiting for the `loading` transition
   * guarantees a fresh document and a clean WebChannel handshake.
   */
  private async hardReloadTab(
    tabId: number,
    cleanUrl: string,
    expectedOrigin?: string,
    timeoutMs = 180_000,
    jobIdForStatus?: string | null
  ): Promise<void> {
    let curUrl = "";
    try {
      const curTab = await this.tabs.get(tabId);
      curUrl = curTab?.url || curTab?.pendingUrl || "";
    } catch {
      curUrl = "";
    }
    const stripHash = (u: string): string => u.split("#")[0].replace(/\/+$/, "");
    const sameDocument = Boolean(curUrl && stripHash(curUrl) === stripHash(cleanUrl));
    const isRealChrome =
      typeof chrome !== "undefined" && Boolean((chrome as { runtime?: { id?: string } }).runtime?.id);

    if (sameDocument) {
      let sawLoading = false;
      const loadingListener = (updatedId: number, info: { status?: string }) => {
        if (updatedId === tabId && info.status === "loading") {
          sawLoading = true;
        }
      };
      if (isRealChrome) {
        this.tabs.onUpdated.addListener(loadingListener);
      }
      try {
        try {
          await this.tabs.update(tabId, { active: true });
        } catch {
          // ignore activation error
        }
        await this.tabs.reload(tabId);
        if (isRealChrome) {
          const loadWaitDeadline = Date.now() + 1_500;
          while (!sawLoading && Date.now() < loadWaitDeadline) {
            try {
              const t = await this.tabs.get(tabId);
              if (t.status === "loading") {
                sawLoading = true;
                break;
              }
            } catch {
              break;
            }
            await new Promise((r) => setTimeout(r, 60));
          }
        }
      } finally {
        if (isRealChrome) {
          this.tabs.onUpdated.removeListener(loadingListener);
        }
      }
      await this.waitForTabComplete(tabId, expectedOrigin, timeoutMs, jobIdForStatus);
      return;
    }

    await this.tabs.update(tabId, { url: cleanUrl, active: true }).catch(async () => {
      await this.tabs.reload(tabId);
    });
    await this.waitForTabComplete(tabId, expectedOrigin, timeoutMs, jobIdForStatus);
  }

  public async recycleTab(mode: RecycleMode): Promise<void> {
    this.zeroDom.abortActive();
    this.zeroDom.clearConversation();
    await this.reconcileWorkerTabs();
    if (this.workerTabId === null) {
      this.client.setState("IDLE", null);
      await this.client.emitHeartbeat();
      return;
    }
    this.client.setState("RECYCLING", null);
    // Eco RAM park ONLY when the slot's last job ran via Zero-DOM (so tabs aren't needed).
    // For Chrome-Tab lane jobs (Gemini 4 Neon / Helium High / Claude / DeepSeek), keep the warm
    // tab alive via instant RECYCLE_NEW_CHAT until HIBERNATE_TAB fires after idle_ttl_sec (cuts
    // cold start latency from ~6s down to <0.5s!).
    if (this.zeroDomMode && this.lastExecutedLane === "zero_dom") {
      const tabId = this.workerTabId;
      try {
        await this.tabs.update(tabId, { url: getOrbitWorkerParkUrl() });
        await this.closeDuplicateWorkerTabs(tabId, "https://gemini.google.com");
        await this.ensureWorkerWindowCanonicalGeometry();
      } catch {
        this.workerTabId = null;
        this.workerWindowId = null;
        await this.persistWorkerTabState();
      }
      this.client.setState("IDLE", null);
      await this.client.emitHeartbeat(true);
      return;
    }
    if (mode === "reload" || this.tabDirtyAfterError) {
      this.tabDirtyAfterError = false;
      const cleanUrl = withOrbitWorkerHash(this.activeTargetUrl.split("/app/")[0].includes("gemini.google.com")
        ? "https://gemini.google.com/app"
        : this.activeTargetUrl);
      await this.hardReloadTab(this.workerTabId, cleanUrl, expectedOriginOf(cleanUrl), 60_000);
    } else {
      let recycledOk = false;
      try {
        const resp = (await this.tabs.sendMessage(this.workerTabId, { type: "RECYCLE_NEW_CHAT" })) as
          | { ok?: boolean }
          | undefined;
        recycledOk = Boolean(resp?.ok);
      } catch {
        recycledOk = false;
      }
      if (!recycledOk) {
        const cleanUrl = withOrbitWorkerHash(this.activeTargetUrl.includes("gemini.google.com")
          ? "https://gemini.google.com/app"
          : this.activeTargetUrl);
        await this.hardReloadTab(this.workerTabId, cleanUrl, expectedOriginOf(cleanUrl), 60_000);
      }
    }
    this.client.setState("IDLE", null);
    await this.client.emitHeartbeat(true);
  }

  public async cancelJob(jobId: string): Promise<void> {
    this.tabOwnedJobs.delete(jobId);
    if (this.client.getActiveJobId() !== jobId) {
      return;
    }
    this.tabDirtyAfterError = true;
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

    // v3.9.0 Smart Gemini 4 Transport Routing:
    // Zero-DOM (`StreamGenerate`) runs fast (~3-7s, ~0 MB RAM) for Auto, Helium Low, and Helium Medium,
    // whereas Google's legacy `StreamGenerate` endpoint refuses/hangs (33s 0-byte EOF) on Gemini 4
    // Neon (`4_neon_*` [3,*]), `4_hydrogen_high` ([1,2]), and `4_carbon` — route those directly to
    // the warm Chrome Tab (`processSession` / `multi-watch`) without burning 70s on Zero-DOM fallbacks!
    const normalizedGemKey = normalizeModelKey(cmd.selected_model);
    const requiresProcessSessionTab =
      normalizedGemKey === "4_hydrogen_high" ||
      normalizedGemKey.startsWith("4_neon_") ||
      normalizedGemKey === "4_carbon";
    const useZeroDom =
      isGeminiProvider &&
      (cmd.zero_dom_mode ?? this.zeroDomMode) &&
      Date.now() >= this.zeroDomCooldownUntil &&
      !requiresProcessSessionTab &&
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
      const reqModelZd = cmd.selected_model || "";
      const isDeepThinking =
        /\b(high|max|extended|ultra|carbon|r1|opus)\b/i.test(reqModelZd) ||
        (/\b(neon|pro)\b/i.test(reqModelZd) && !/\b(low|medium)\b/i.test(reqModelZd));
      const zTimeoutMs = isDeepThinking ? 720_000 : 120_000;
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
      // v3.9.0 Zero-DOM Fast Self-Heal & Tab Fallback on Turn 0:
      // On legacy BardChatUi accounts a 1-off hiccup heals after 1 token refresh retry;
      // on Gemini 4 (`boq_gemini-web-uiserver_*`) accounts legacy StreamGenerate rejects
      // consistently while the Chrome Tab (`executeGraphqlStream`) succeeds cleanly.
      // NEVER abort with SLOT_ALERT(UPSTREAM_ERROR) on Zero-DOM failure — open a 20-min
      // per-slot Zero-DOM circuit-breaker and fall straight through to Chrome Tab on the SAME slot!
      if (
        !zRes.ok &&
        ((zRes.error_code === "GEMINI_TRANSIENT_ERROR" &&
          this.zeroDomConsecutiveTransientErrors === 0) ||
          (zRes.error_code === "ZERO_DOM_EMPTY" && Date.now() - zStart < 45_000))
      ) {
        this.client.sendLoadingStatus(
          cmd.job_id,
          "⚡ Zero-DOM hiccup — refreshing token & retrying…"
        );
        await new Promise((r) => setTimeout(r, 1500));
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
      }
      if (!zRes.ok && zRes.error_code === "GEMINI4_GRAPHQL_TAB_ONLY") {
        this.zeroDomCooldownUntil = Date.now() + 60 * 60_000;
      } else if (!zRes.ok && zRes.error_code === "GEMINI_TRANSIENT_ERROR") {
        this.zeroDomConsecutiveTransientErrors++;
        this.zeroDomCooldownUntil = Date.now() + 20 * 60_000;
        this.client.sendLoadingStatus(
          cmd.job_id,
          "[ZD] fallback_tab reason=GEMINI_TRANSIENT_ERROR cooldown=20m"
        );
      }
      if (zRes.ok) {
        this.zeroDomConsecutiveTransientErrors = 0;
        this.zeroDomCooldownUntil = 0;
        this.lastExecutedLane = "zero_dom";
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
        void this.client.emitHeartbeat(true);
        return;
      }
      if (!zRes.fallbackToTab) {
        this.client.sendCritical({
          type: "JOB_RESULT",
          slot_id: cmd.slot_id,
          job_id: cmd.job_id,
          status: "error",
          output_path: null,
          summary_path: null,
          checksum_sha256: null,
          error_code: zRes.error_code,
          summary_text: zRes.detail ?? undefined,
        });
        this.client.setState("IDLE", null);
        void this.client.emitHeartbeat(true);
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
    // Reconcile & adopt any surviving [OrbitWorker] tab first so we NEVER spawn a duplicate window!
    if (this.workerTabId === null) {
      await this.reconcileWorkerTabs(targetOrigin);
    }
    if (this.workerTabId === null) {
      await this.wakeTab(routedUrl, cmd.job_id);
    } else {
      await this.closeDuplicateWorkerTabs(this.workerTabId, targetOrigin);
      try {
        const curTab = await this.tabs.get(this.workerTabId);
        const curUrl = curTab?.url || curTab?.pendingUrl || "";
        // If existing tab is blank, dirty after a previous error/cancel, or not yet on target provider,
        // force a genuine reload/navigation to routedUrl so stale error bubbles (`mc=91`/`mc=69`) or
        // broken WebChannel state NEVER poison the next job!
        if (this.tabDirtyAfterError || !targetOrigin || !curUrl.startsWith(targetOrigin)) {
          this.tabDirtyAfterError = false;
          this.client.sendLoadingStatus(cmd.job_id, loadingLabelForProvider(effectiveProvider, "page"));
          await this.hardReloadTab(this.workerTabId, routedUrl, targetOrigin, 180_000, cmd.job_id);
        } else if (curTab.status !== "complete") {
          // Slow network: tab is STILL spinning — wait cleanly instead of failing!
          await this.waitForTabComplete(this.workerTabId, targetOrigin, 180_000, cmd.job_id);
        } else {
          // Always ensure a brand-new clean conversation before Turn 0 — even when a prior turn failed
          // on bare `/app#orbit_worker=1` without pushing `/app/<cid>` to the URL bar!
          const oldConvRe = /\/app\/[a-zA-Z0-9_-]{4,}|\/chat\/[a-zA-Z0-9_-]{4,}|\/a\/chat\/s\/[a-zA-Z0-9_-]{4,}/;
          const isOldConvUrl = oldConvRe.test(curUrl);
          // v4.0.0: Prefer instant in-place New Chat (`ENSURE_CLEAN_NEW_CHAT`) over hard page
          // reload on healthy tabs so Gemini's live `processSession` / `chooseServer` WebChannel
          // stays warm (~0.3s clean reset, eliminating Classic Angular cold-tab submit stalls!).
          // Hard navigation is only used when `tabDirtyAfterError` is set or New Chat fails.
          const cleanResp = (await this.tabs
            .sendMessage(this.workerTabId, { type: "ENSURE_CLEAN_NEW_CHAT" })
            .catch(() => null)) as { ok?: boolean; clean?: boolean } | null;
          const needsHardNav = isOldConvUrl
            ? !cleanResp?.clean
            : cleanResp !== null && cleanResp.clean === false;
          if (needsHardNav) {
            await this.hardReloadTab(this.workerTabId, routedUrl, targetOrigin, 60_000, cmd.job_id);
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
      this.tabOwnedJobs.delete(cmd.job_id);
      this.client.setState("HIBERNATED", null);
      this.client.sendCritical({
        type: "SLOT_ALERT",
        slot_id: cmd.slot_id,
        job_id: cmd.job_id,
        reason: "DOM_ERROR",
        detail: "Failed to allocate worker tab",
      });
      return;
    }

    // Never run a Chrome tab job in a minimized window (Chromium Occlusion Throttling freezes
    // Blink/Angular composer flush and stalls prompt submission!)
    await this.ensureWorkerWindowCanonicalGeometry();

    // Guarantee MAIN-world Zero-Render NetTap is installed on Gemini Chrome tabs before submit
    if (isGeminiProvider) {
      await this.ensureMainWorldNetTap(this.workerTabId);
    }

    // Strict Readiness Gate: NEVER inject/send prompt data until provider composer UI is genuinely mounted (up to 180s)!
    const ready = await this.waitForDomHydration(180_000, cmd.job_id);
    if (!ready) {
      this.tabOwnedJobs.delete(cmd.job_id);
      this.client.setState("HIBERNATED", null);
      this.client.sendCritical({
        type: "SLOT_ALERT",
        slot_id: cmd.slot_id,
        job_id: cmd.job_id,
        reason: "DOM_ERROR",
        detail: `SLOW_NETWORK_LOAD: Timed out (180s) waiting for ${effectiveProvider} page & composer UI to finish loading`,
      });
      return;
    }

    await this.ensureWorkerWindowCanonicalGeometry();

    // Re-ensure MAIN-world NetTap AFTER hydration in case tab navigated/redirected while waking!
    if (isGeminiProvider) {
      await this.ensureMainWorldNetTap(this.workerTabId);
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
            alert_reason?: AlertReason;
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
        this.lastExecutedLane = (res.executed_lane ?? "chrome_tab") === "zero_dom" ? "zero_dom" : "chrome_tab";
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
        void this.client.emitHeartbeat(true);
      } else if (res.alert_reason) {
        // v1.1.3 Same-Slot Zero-DOM Upgrade: if DOM failed with transient DOM_ERROR/STREAM_STALL on Turn 1
        // and we didn't try Zero-DOM yet (e.g. header was just learned/shared), try Zero-DOM
        // directly on this slot before triggering a cross-profile failover!
        if (
          (res.alert_reason === "DOM_ERROR" || res.alert_reason === "STREAM_STALL") &&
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
          const reqModelUp = cmd.selected_model || "";
          const isDeepUpgrade =
            /\b(high|max|extended|ultra|carbon|r1|opus)\b/i.test(reqModelUp) ||
            (/\b(neon|pro)\b/i.test(reqModelUp) && !/\b(low|medium)\b/i.test(reqModelUp));
          const zUpgrade = await this.zeroDom.executePrompt({
            jobId: cmd.job_id,
            promptText: wrappedPrompt,
            delimiterNonce: cmd.delimiter_nonce,
            requestedModel: cmd.selected_model,
            modelHeaderHint: cmd.model_header_hint,
            modelEndpointHint: cmd.model_endpoint_hint,
            timeoutMs: isDeepUpgrade ? 720_000 : 120_000,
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
            this.lastExecutedLane = "zero_dom";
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
            void this.client.emitHeartbeat(true);
            return;
          }
        }
        this.tabDirtyAfterError = true;
        this.tabOwnedJobs.delete(cmd.job_id);
        const isHardQuarantine =
          res.alert_reason === "NEEDS_HUMAN" || res.alert_reason === "SESSION_EXPIRED";
        this.client.setState(isHardQuarantine ? "QUARANTINED" : "HIBERNATED", null);
        this.client.sendCritical({
          type: "SLOT_ALERT",
          slot_id: cmd.slot_id,
          job_id: cmd.job_id,
          reason: res.alert_reason,
          detail: res.detail,
        });
      } else {
        this.tabDirtyAfterError = true;
        this.tabOwnedJobs.delete(cmd.job_id);
        this.client.sendCritical({
          type: "JOB_RESULT",
          slot_id: cmd.slot_id,
          job_id: cmd.job_id,
          status: "error",
          output_path: null,
          summary_path: null,
          checksum_sha256: null,
          error_code: res.error_code,
          summary_text: res.detail ?? undefined,
        });
        this.client.setState("IDLE", null);
        void this.client.emitHeartbeat(true);
      }
    } catch (err) {
      if (this.client.getActiveJobId() !== cmd.job_id) {
        return;
      }
      this.tabDirtyAfterError = true;
      this.tabOwnedJobs.delete(cmd.job_id);
      this.client.setState("HIBERNATED", null);
      this.client.sendCritical({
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
    // v3.9.0 2-Phase Adaptive Effort promotion: if Turn 0 ran fast on Zero-DOM (`Helium (Low)`),
    // and Turn 1 upgrades to a `processSession`-required tier (`Helium (High)` / `Neon (*)` / `Carbon`),
    // promote the Zero-DOM `[cid]` smoothly into the Chrome tab on `/app/<cid>` instead of stalling on StreamGenerate!
    const effectiveFollowupEffortModel =
      cmd.adaptive_low_effort && followupModel && /\((?:high|medium)\)|\b(?:high|medium)\b/i.test(followupModel)
        ? followupModel
            .replace(/\((?:high|medium)\)/gi, "(Low)")
            .replace(/\b(?:high|medium)\b/gi, "Low")
        : followupModel;
    const followupNormKey = normalizeModelKey(effectiveFollowupEffortModel);
    const followupRequiresProcessSessionTab =
      followupNormKey === "4_hydrogen_high" ||
      followupNormKey.startsWith("4_neon_") ||
      followupNormKey === "4_carbon";
    if (isGeminiFollowup && followupRequiresProcessSessionTab && this.zeroDom.hasConversation(cmd.job_id)) {
      const priorCid = this.zeroDom.getConversationCid(cmd.job_id);
      if (priorCid) {
        const cleanCid = priorCid.replace(/^c_/, "");
        this.activeTargetUrl = `https://gemini.google.com/app/${cleanCid}`;
      }
      this.zeroDom.clearConversation(cmd.job_id);
      this.tabOwnedJobs.add(cmd.job_id);
    }
    const hasActiveDomTabOwner =
      this.tabOwnedJobs.has(cmd.job_id) ||
      (this.workerTabId !== null && !this.zeroDom.hasConversation(cmd.job_id));

    // v3.4.1 Strict Provider & Lane Isolation: ONLY use Zero-DOM when the follow-up is genuinely Gemini
    // AND this job is not already owned by a live Chrome Tab AND effort doesn't require processSession!
    const canZeroDomFollowup =
      isGeminiFollowup &&
      Date.now() >= this.zeroDomCooldownUntil &&
      !followupRequiresProcessSessionTab &&
      !hasBinaryMediaPayloads(cmd.context_payloads) &&
      !hasActiveDomTabOwner &&
      (this.zeroDom.hasConversation(cmd.job_id) ||
        (this.zeroDomMode &&
          cmd.turn_index === 1 &&
          (await this.zeroDom.canHandleModel(followupModel))));
    if (canZeroDomFollowup) {
      const effFollowModelStr = (effectiveFollowupEffortModel ?? this.zeroDom.getLastRequestedModel()) || "";
      const isDeepFollowup =
        /\b(high|max|extended|ultra|carbon|r1|opus)\b/i.test(effFollowModelStr) ||
        (/\b(neon|pro)\b/i.test(effFollowModelStr) && !/\b(low|medium)\b/i.test(effFollowModelStr));
      const zFollowTimeoutMs = isDeepFollowup ? 720_000 : 120_000;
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
      }
      if (!zRes.ok && zRes.error_code === "GEMINI4_GRAPHQL_TAB_ONLY") {
        this.zeroDomCooldownUntil = Date.now() + 60 * 60_000;
      } else if (!zRes.ok && zRes.error_code === "GEMINI_TRANSIENT_ERROR") {
        this.zeroDomConsecutiveTransientErrors++;
        this.zeroDomCooldownUntil = Date.now() + 20 * 60_000;
        this.client.sendLoadingStatus(
          cmd.job_id,
          "[ZD] followup_fallback_tab reason=GEMINI_TRANSIENT_ERROR cooldown=20m"
        );
      }
      if (zRes.ok) {
        this.zeroDomConsecutiveTransientErrors = 0;
        this.zeroDomCooldownUntil = 0;
        this.lastExecutedLane = "zero_dom";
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
        void this.client.emitHeartbeat(true);
        return;
      }
      if (!zRes.fallbackToTab) {
        this.client.sendCritical({
          type: "JOB_RESULT",
          slot_id: cmd.slot_id,
          job_id: cmd.job_id,
          status: "error",
          output_path: null,
          summary_path: null,
          checksum_sha256: null,
          error_code: zRes.error_code,
          summary_text: zRes.detail ?? undefined,
        });
        this.client.setState("IDLE", null);
        void this.client.emitHeartbeat(true);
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
    const expectedConvMatch = effectiveFollowupUrl.match(/\/(?:app|chat|a\/chat\/s)\/([a-zA-Z0-9_-]{4,})/);
    const expectedConvPath = expectedConvMatch ? expectedConvMatch[0] : null;
    let tabReady = false;
    if (this.workerTabId !== null) {
      try {
        const cur = await this.tabs.get(this.workerTabId);
        const curUrl = cur?.url || cur?.pendingUrl || "";
        tabReady = Boolean(
          followupOrigin &&
            curUrl.startsWith(followupOrigin) &&
            (!expectedConvPath || curUrl.includes(expectedConvPath))
        );
      } catch {
        this.workerTabId = null;
      }
    }
    if (!tabReady) {
      await this.wakeTab(effectiveFollowupUrl, cmd.job_id);
      if (this.workerTabId !== null) {
        if (isGeminiFollowup) {
          await this.ensureMainWorldNetTap(this.workerTabId);
        }
        await this.waitForDomHydration(180_000, cmd.job_id);
        if (isGeminiFollowup && this.workerTabId !== null) {
          await this.ensureMainWorldNetTap(this.workerTabId);
        }
      }
    }
    if (this.workerTabId === null) {
      this.tabOwnedJobs.delete(cmd.job_id);
      this.client.setState("HIBERNATED", null);
      this.client.sendCritical({
        type: "SLOT_ALERT",
        slot_id: cmd.slot_id,
        job_id: cmd.job_id,
        reason: "DOM_ERROR",
        detail: "Worker tab missing for follow-up turn",
      });
      return;
    }

    await this.ensureWorkerWindowCanonicalGeometry();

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
            alert_reason?: AlertReason;
          };
      res = (await this.tabs.sendMessage(this.workerTabId, {
        type: "EXECUTE_FOLLOWUP",
        payload: cmd,
      })) as typeof res;

      if (this.client.getActiveJobId() !== cmd.job_id) {
        return;
      }

      if (res.ok) {
        this.lastExecutedLane = (res.executed_lane ?? "chrome_tab") === "zero_dom" ? "zero_dom" : "chrome_tab";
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
        void this.client.emitHeartbeat(true);
      } else if (res.alert_reason) {
        this.tabDirtyAfterError = true;
        this.tabOwnedJobs.delete(cmd.job_id);
        const isHardQuarantine =
          res.alert_reason === "NEEDS_HUMAN" || res.alert_reason === "SESSION_EXPIRED";
        this.client.setState(isHardQuarantine ? "QUARANTINED" : "HIBERNATED", null);
        this.client.sendCritical({
          type: "SLOT_ALERT",
          slot_id: cmd.slot_id,
          job_id: cmd.job_id,
          reason: res.alert_reason,
          detail: res.detail,
        });
      } else {
        this.tabDirtyAfterError = true;
        this.tabOwnedJobs.delete(cmd.job_id);
        this.client.sendCritical({
          type: "JOB_RESULT",
          slot_id: cmd.slot_id,
          job_id: cmd.job_id,
          status: "error",
          output_path: null,
          summary_path: null,
          checksum_sha256: null,
          error_code: res.error_code,
          summary_text: res.detail ?? undefined,
        });
        this.client.setState("IDLE", null);
        void this.client.emitHeartbeat(true);
      }
    } catch (err) {
      if (this.client.getActiveJobId() !== cmd.job_id) {
        return;
      }
      this.tabDirtyAfterError = true;
      this.tabOwnedJobs.delete(cmd.job_id);
      this.client.setState("HIBERNATED", null);
      this.client.sendCritical({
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
    this.workerWindowId = null;
    void this.persistWorkerTabState();

    if (!slotId) return;
    // If no job was actively running, simply return cleanly to HIBERNATED without quarantining!
    if (!lostJob) {
      this.client.setState("HIBERNATED", null);
      void this.client.emitHeartbeat();
      return;
    }

    this.tabOwnedJobs.delete(lostJob);
    this.client.setState("HIBERNATED", null);
    this.client.sendCritical({
      type: "SLOT_ALERT",
      slot_id: slotId,
      job_id: lostJob,
      reason: "DOM_ERROR",
      detail: "Worker tab was closed during active job",
    });
  }
}
