/**
 * In-Chrome Zero-DOM Fast Lane (`ZeroDomClient`).
 *
 * Executes Gemini `StreamGenerate` directly from the MV3 Background Service Worker
 * using Chrome's own authenticated network stack (`credentials: "include"` — 100% real
 * Chrome TLS/HTTP3 fingerprint + live rotating Google cookies, ZERO rendered DOM!).
 *
 * Zero-Loss Guarantee:
 * - Reads raw UTF-8 `wrb.fr` frames incrementally until exact HTTP EOF.
 * - Preserves `[cid, rid, rcid]` conversation context across multi-turn tool calls.
 * - Learns live Gemini 4 model headers (`x-goog-ext-525001261-jspb`) automatically from
 *   real browser traffic and persists them in `chrome.storage.local`.
 * - If any prerequisite is unmet (binary media upload required, unlearned model header,
 *   session redirect, non-200 HTTP, or empty/unparseable stream), returns
 *   `fallbackToTab: true` so TabLifecycleController seamlessly completes the exact same
 *   job on the hidden Native Tab with zero data loss!
 */

import {
  computeSha256Hex,
  parseWorkerResponse,
  sanitizeLiveStreamPreview,
} from "../shared/delimiter";
import { JobResultKind, QuotaInfo } from "../shared/protocol";
import {
  buildCanonicalModelSlug,
  parseModelEffort,
  PROVIDER_REGISTRY,
  ProviderAdapter,
  ProviderSpec,
  resolveSemanticTier,
} from "../shared/provider";
import {
  createWrbParseState,
  feedWrbStreamChunk,
  flushWrbStream,
} from "../content/netTap";

const DEFAULT_STREAM_ENDPOINT =
  "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate";
const MODEL_HEADERS_STORAGE_KEY = "orbit_zero_dom_model_headers_v1";
const TOKEN_TTL_MS = 20 * 60 * 1000; // v1.3.0: 20-min warm SNlM0e token cache to cut Turn-1 GET latency
const GEMINI_TRANSIENT_PREVIEW_RE =
  /(i encountered an error doing what you asked|something went wrong\.?\s*(?:please )?try again|an error occurred\.?\s*(?:please )?try again|i'm having a hard time fulfilling your request|can i help you with something else instead|seem to be encountering an error|couldn't (?:process|generate|complete) (?:your |the )?(?:request|response|file)|tôi gặp lỗi khi thực hiện|gặp sự cố khi thực hiện|bạn có thể thử lại không|có vẻ đang gặp lỗi|đã xảy ra lỗi(?:\s+khi (?:xử lý|thực hiện)|\.|,)?|không thể xử lý yêu cầu|vui lòng thử lại sau)/i;

function generateUpperUuidV4(): string {
  try {
    const c = (globalThis as unknown as { crypto?: { randomUUID?: () => string } }).crypto;
    if (c && typeof c.randomUUID === "function") {
      return c.randomUUID().toUpperCase();
    }
  } catch {
    // fallback below
  }
  return "XXXXXXXX-XXXX-4XXX-YXXX-XXXXXXXXXXXX".replace(/[XY]/g, (ch) => {
    const r = Math.floor(Math.random() * 16);
    const v = ch === "X" ? r : (r & 0x3) | 0x8;
    return v.toString(16).toUpperCase();
  });
}

/**
 * v3.7.0 Per-Request Dynamic Gemini Model Header Sanitizer:
 * Prevents cross-account/cross-request collisions on `x-goog-ext-525001261-jspb` by:
 * 1) Stripping any leaked conversation id (`arr[4] = null`),
 * 2) Replacing the frozen single-request UUID at `arr[16]` with a fresh uppercase UUIDv4
 *    (or a neutral placeholder when `forStorage` is true),
 * 3) Syncing the build label at `arr[17]` with the active profile's live `tok.bl` when same boq service,
 * 4) Preserving exact model/effort selectors (`arr[14]`, `arr[15]`) untouched.
 */
/**
 * v3.8.0 Model-Family + Effort Integrity Guard:
 * Verified live against Gemini 4 (`x-goog-ext-525001261-jspb` indices [14, 15]):
 *   - arr[14]: 1 = Helium/Hydrogen, 3 = Neon, 6 = Auto
 *   - arr[15]: 1 = Low, 4 = Medium, 2 = High, null = Default
 * Prevents BOTH cross-family poisoning (Helium <-> Neon) AND cross-effort poisoning
 * (e.g. Helium Low [1,1] cached under 4_hydrogen_high which requires [1,2]).
 */
export function expectedGeminiHeaderIds(modelKey: string): {
  modelId: number | null;
  effortId: number | null;
  requireExactEffort: boolean;
} | null {
  if (modelKey === "auto") {
    return { modelId: 6, effortId: null, requireExactEffort: false };
  }
  const effortId = modelKey.endsWith("_low")
    ? 1
    : modelKey.endsWith("_medium")
      ? 4
      : modelKey.endsWith("_high")
        ? 2
        : null;
  const requireExactEffort = effortId !== null;
  if (modelKey.startsWith("4_neon_")) {
    return { modelId: 3, effortId, requireExactEffort };
  }
  if (modelKey.startsWith("4_hydrogen_")) {
    return { modelId: 1, effortId, requireExactEffort };
  }
  return null;
}

export function isHeaderCompatibleWithModelKey(modelKey: string, rawHeader: string): boolean {
  const trimmed = (rawHeader || "").trim();
  if (!trimmed.startsWith("[")) return true;
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || parsed.length <= 16) return true;
    const expected = expectedGeminiHeaderIds(modelKey);
    if (!expected) return true;
    const modelId = parsed[14];
    const effortId = parsed[15];
    if (expected.modelId !== null && typeof modelId === "number" && modelId !== expected.modelId) {
      return false;
    }
    if (expected.requireExactEffort && typeof effortId === "number" && effortId !== expected.effortId) {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

/**
 * v3.8.0 Zero-Warmup Gemini 4 Header Synthesizer:
 * Given ANY valid learned Gemini 4 template header (`arr.length > 17`), deterministically
 * derives the exact `[arr[14], arr[15]]` header for any Gemini 4 model+effort (`auto`,
 * `4_hydrogen_low/med/high`, `4_neon_low/med/high`) while preserving live feature flags
 * (`arr[8]`), build label (`arr[17]`), and timezone (`arr[27]`).
 */
export function synthesizeGeminiModelHeader(
  modelKey: string,
  templateHeader: string,
  liveBl?: string | null
): string | null {
  const expected = expectedGeminiHeaderIds(modelKey);
  if (!expected) return null;
  const trimmed = (templateHeader || "").trim();
  if (!trimmed.startsWith("[")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || parsed.length <= 17) return null;
    parsed[4] = null;
    parsed[14] = expected.modelId;
    parsed[15] = expected.effortId;
    return sanitizeGeminiModelHeader(JSON.stringify(parsed), liveBl, false);
  } catch {
    return null;
  }
}

function hasExplicitEffortId(rawHeader?: string | null): boolean {
  if (!rawHeader || !rawHeader.trim().startsWith("[")) return false;
  try {
    const parsed = JSON.parse(rawHeader.trim());
    return Array.isArray(parsed) && parsed.length > 16 && typeof parsed[15] === "number";
  } catch {
    return false;
  }
}

export function sanitizeGeminiModelHeader(
  rawHeader: string,
  liveBl?: string | null,
  forStorage = false
): string {
  const trimmed = (rawHeader || "").trim();
  if (!trimmed.startsWith("[")) return trimmed;
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || parsed.length <= 16) return trimmed;
    if (typeof parsed[4] === "string") {
      parsed[4] = null;
    }
    if (typeof parsed[16] === "string" || parsed[16] === null) {
      parsed[16] = forStorage ? "00000000-0000-4000-8000-000000000000" : generateUpperUuidV4();
    }
    if (!forStorage && liveBl && liveBl.startsWith("boq_") && parsed.length > 17 && Array.isArray(parsed[17])) {
      const existing = typeof parsed[17][0] === "string" ? parsed[17][0] : "";
      const existingSvc = existing.match(/^(boq_[a-z0-9-]+_)/i)?.[1]?.toLowerCase() ?? "";
      const liveSvc = liveBl.match(/^(boq_[a-z0-9-]+_)/i)?.[1]?.toLowerCase() ?? "";
      if (!existingSvc || existingSvc === liveSvc) {
        parsed[17] = [liveBl];
      }
    }
    return JSON.stringify(parsed);
  } catch {
    return trimmed;
  }
}

export interface GeminiSessionTokens {
  at: string;
  bl: string;
  fsid: string;
  fetchedAt: number;
}

export interface LearnedModelHeader {
  header: string;
  endpointUrl?: string;
  updatedAt: number;
}

export interface ZeroDomPromptParams {
  jobId: string;
  promptText: string;
  delimiterNonce: string;
  requestedModel?: string | null;
  forceRefreshTokens?: boolean;
  preferLowEffort?: boolean;
  modelHeaderHint?: string | null;
  modelEndpointHint?: string | null;
  timeoutMs?: number;
  onStream?: (preview: string, thinkingChars: number, totalChars: number, thinkingText: string, thinkingSec: number) => void;
  onStatus?: (label: string) => void;
}

export type ZeroDomResult =
  | {
      ok: true;
      artifact: string;
      summary: string;
      checksum_sha256: string;
      result_kind: JobResultKind;
      conversationCtx: [string, string, string] | null;
      executed_model?: string | null;
      executed_lane?: "zero_dom";
    }
  | {
      ok: false;
      fallbackToTab: boolean;
      error_code: string;
      detail: string;
    };

export function describeExecutedZeroDomModel(modelKey: string, requested?: string | null): string {
  const cleanReq = (requested ?? "").trim();
  const effFromKey = ((): string => {
    if (modelKey.endsWith("_low")) return "Low";
    if (modelKey.endsWith("_medium")) return "Medium";
    if (modelKey.endsWith("_high")) return "High";
    return "";
  })();
  if (modelKey === "auto") return "Auto";
  if (modelKey === "4_carbon") return "Carbon";
  if (modelKey.startsWith("4_hydrogen_")) {
    const base = /hydrogen/i.test(cleanReq) ? "4 Hydrogen" : "Helium";
    return effFromKey ? `${base} (${effFromKey})` : (cleanReq || base);
  }
  if (modelKey.startsWith("4_neon_")) {
    return effFromKey ? `Neon (${effFromKey})` : (cleanReq || "Neon");
  }
  return cleanReq || "Gemini";
}

export function normalizeModelKey(raw?: string | null): string {
  const s = (raw ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!s || s === "follow" || s === "global") return "default";
  const tier = resolveSemanticTier(s);
  const effort = parseModelEffort(s) ?? "default";
  if (tier === "auto") return "auto";
  // Keep `4_hydrogen_*` / `4_neon_*` / `4_carbon` canonical keys so existing Zero-DOM learned headers
  // seamlessly transfer across Gemini model renames (e.g. Hydrogen -> Helium)!
  if (tier === "fast") return `4_hydrogen_${effort}`;
  if (tier === "pro") return `4_neon_${effort}`;
  if (tier === "ultra") return "4_carbon";
  return buildCanonicalModelSlug("gemini", s, "custom") + `_${effort}`;
}

export function extractSessionTokensFromHtml(html: string): GeminiSessionTokens | null {
  if (!html || html.length < 200) return null;
  const atMatch = html.match(/"SNlM0e"\s*:\s*"([^"]+)"/);
  if (!atMatch || !atMatch[1]) return null;
  const blMatch = html.match(/"cfb2h"\s*:\s*"([^"]+)"/);
  const fsidMatch = html.match(/"FdrFJe"\s*:\s*"([^"]+)"/);
  return {
    at: atMatch[1],
    bl: blMatch?.[1] ?? "boq_assistant-bard-web-server_20260101.00_p0",
    fsid: fsidMatch?.[1] ?? "",
    fetchedAt: Date.now(),
  };
}

export class ZeroDomClient implements ProviderAdapter {
  public readonly spec: ProviderSpec = PROVIDER_REGISTRY.gemini;
  private tokens: GeminiSessionTokens | null = null;
  private learnedHeaders = new Map<string, LearnedModelHeader>();
  private loadedStorage = false;
  private activeConversations = new Map<string, [string, string, string]>();
  private lastConversationCtx: [string, string, string] | null = null;
  private lastRequestedModel: string | null = null;
  private activeAbort: AbortController | null = null;
  private activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private reqCounter = Math.floor(Math.random() * 800000) + 100000;
  private readonly fetchImpl: typeof fetch;

  constructor(fetchImpl?: typeof fetch) {
    this.fetchImpl = fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  public async ensureLoadedHeaders(): Promise<void> {
    if (this.loadedStorage) return;
    this.loadedStorage = true;
    try {
      const storage = (globalThis as unknown as { chrome?: typeof chrome }).chrome?.storage?.local;
      if (!storage?.get) return;
      const data = await storage.get([MODEL_HEADERS_STORAGE_KEY]);
      const raw = data?.[MODEL_HEADERS_STORAGE_KEY];
      if (raw && typeof raw === "object") {
        let pruned = false;
        for (const [k, v] of Object.entries(raw as Record<string, LearnedModelHeader>)) {
          if (v && typeof v.header === "string" && v.header.length > 0) {
            if (!isHeaderCompatibleWithModelKey(k, v.header)) {
              pruned = true;
              continue;
            }
            this.learnedHeaders.set(k, {
              ...v,
              header: sanitizeGeminiModelHeader(v.header, null, true),
            });
          }
        }
        if (pruned && storage.set) {
          const obj: Record<string, LearnedModelHeader> = {};
          for (const [k, v] of this.learnedHeaders.entries()) obj[k] = v;
          void storage.set({ [MODEL_HEADERS_STORAGE_KEY]: obj }).catch(() => {});
        }
      }
    } catch {
      // ignore storage unavailability in tests
    }
  }

  public async recordLearnedModelHeader(
    modelLabel: string,
    header: string,
    endpointUrl?: string
  ): Promise<void> {
    const key = normalizeModelKey(modelLabel);
    if (!header || header.trim().length === 0) return;
    if (!isHeaderCompatibleWithModelKey(key, header)) return;
    await this.ensureLoadedHeaders();
    // v3.7.5: Never downgrade an explicit effort header (e.g. [3, 2] for 4_neon_high)
    // with a null-effort header (e.g. [3, null] leaked from background RPCs).
    const requiresExplicitEffort = /_(?:low|medium|high)$/.test(key);
    const prev = this.learnedHeaders.get(key);
    if (
      requiresExplicitEffort &&
      !hasExplicitEffortId(header) &&
      prev &&
      hasExplicitEffortId(prev.header)
    ) {
      return;
    }
    this.learnedHeaders.set(key, {
      header: sanitizeGeminiModelHeader(header, null, true),
      endpointUrl: endpointUrl && endpointUrl.startsWith("https://") ? endpointUrl : undefined,
      updatedAt: Date.now(),
    });
    try {
      const storage = (globalThis as unknown as { chrome?: typeof chrome }).chrome?.storage?.local;
      if (storage?.set) {
        const obj: Record<string, LearnedModelHeader> = {};
        for (const [k, v] of this.learnedHeaders.entries()) obj[k] = v;
        await storage.set({ [MODEL_HEADERS_STORAGE_KEY]: obj });
      }
    } catch {
      // ignore storage write failures
    }
  }

  public async evictLearnedModelHeader(modelKey: string): Promise<void> {
    if (!modelKey || modelKey === "default" || modelKey === "auto") return;
    await this.ensureLoadedHeaders();
    if (!this.learnedHeaders.delete(modelKey)) return;
    try {
      const storage = (globalThis as unknown as { chrome?: typeof chrome }).chrome?.storage?.local;
      if (storage?.set) {
        const obj: Record<string, LearnedModelHeader> = {};
        for (const [k, v] of this.learnedHeaders.entries()) obj[k] = v;
        await storage.set({ [MODEL_HEADERS_STORAGE_KEY]: obj });
      }
    } catch {
      // ignore storage write failures
    }
  }

  public matchesUrl(url: string): boolean {
    return (url || "").toLowerCase().includes("gemini.google.com");
  }

  public hasConversation(jobId: string): boolean {
    return this.activeConversations.has(jobId);
  }

  public getLastRequestedModel(): string | null {
    return this.lastRequestedModel;
  }

  public abortActive(): void {
    if (this.activeAbort) {
      try {
        this.activeAbort.abort("ORBIT_USER_ABORT");
      } catch {
        // ignore
      }
      this.activeAbort = null;
    }
    if (this.activeReader) {
      try {
        void this.activeReader.cancel("ORBIT_USER_ABORT").catch(() => {});
      } catch {
        // ignore
      }
      this.activeReader = null;
    }
  }

  public clearConversation(jobId?: string): void {
    if (jobId) {
      this.activeConversations.delete(jobId);
    } else {
      this.activeConversations.clear();
      this.lastConversationCtx = null;
      this.lastRequestedModel = null;
    }
  }

  private findAnyGemini4TemplateHeader(hint?: string | null): LearnedModelHeader | null {
    const isFullV4 = (h?: string | null): boolean => {
      if (!h || !h.trim().startsWith("[")) return false;
      try {
        const a = JSON.parse(h.trim());
        return Array.isArray(a) && a.length > 17;
      } catch {
        return false;
      }
    };
    if (isFullV4(hint)) {
      return { header: hint!.trim(), updatedAt: Date.now() };
    }
    for (const v of this.learnedHeaders.values()) {
      if (isFullV4(v.header)) return v;
    }
    return null;
  }

  public async canHandleModel(
    requestedModel?: string | null,
    modelHeaderHint?: string | null
  ): Promise<boolean> {
    await this.ensureLoadedHeaders();
    const key = normalizeModelKey(requestedModel);
    // Default/Auto works without a specific model header; specific Gemini 4 models require
    // a live-learned x-goog-ext-525001261-jspb header (exact OR synthesizable from any full Gemini 4 template!)
    if (key === "default" || key === "auto") return true;
    if (modelHeaderHint && modelHeaderHint.trim().length > 0) return true;
    if (this.learnedHeaders.has(key)) return true;
    if (expectedGeminiHeaderIds(key) !== null && this.findAnyGemini4TemplateHeader(modelHeaderHint) !== null) {
      return true;
    }
    return false;
  }

  public async probeQuotaZeroDom(): Promise<QuotaInfo | null> {
    // v1.3.0: NEVER compete with an in-flight Zero-DOM stream on the same cookie jar / HTTP2 pool!
    if (this.activeAbort !== null) {
      return null;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      if (!ctrl.signal.aborted) ctrl.abort("QUOTA_PROBE_TIMEOUT");
    }, 12_000);
    try {
      const resp = await this.fetchImpl("https://gemini.google.com/app", {
        method: "GET",
        credentials: "include",
        redirect: "follow",
        signal: ctrl.signal,
      });
      if (!resp.ok || (resp.url && resp.url.includes("accounts.google.com"))) {
        if (resp.status === 401 || (resp.url && resp.url.includes("accounts.google.com"))) {
          return {
            status: "UNKNOWN",
            auth_status: "LOGGED_OUT",
            remaining_percent: null,
            remaining_requests: null,
            limit_requests: null,
            used_in_window: 0,
            reset_at: null,
            plan_tier: null,
            provider: "gemini",
            active_model: null,
            raw_label: "gemini_logged_out",
            source: "zero_dom_probe",
            updated_at: new Date().toISOString(),
          };
        }
        return null;
      }
      const html = await resp.text();
      const parsed = extractSessionTokensFromHtml(html);
      if (parsed) {
        this.tokens = parsed;
      }
      const tier = /gemini\s+ultra/i.test(html)
        ? "Gemini Ultra"
        : /gemini\s+(?:pro|advanced)/i.test(html) || /"AI Pro"|"Google AI Pro"/i.test(html)
          ? "Gemini Pro"
          : null;
      return {
        status: parsed ? "OK" : "UNKNOWN",
        auth_status: parsed ? "CONNECTED" : "LOGGED_OUT",
        remaining_percent: null,
        remaining_requests: null,
        limit_requests: null,
        used_in_window: 0,
        reset_at: null,
        plan_tier: tier,
        provider: "gemini",
        active_model: parsed ? (this.lastRequestedModel ?? null) : null,
        raw_label: parsed ? "zero_dom_live_probe" : "gemini_logged_out",
        source: "zero_dom_probe",
        updated_at: new Date().toISOString(),
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  public async refreshSessionTokens(
    force = false,
    parentSignal?: AbortSignal
  ): Promise<GeminiSessionTokens | null> {
    if (!force && this.tokens && Date.now() - this.tokens.fetchedAt < TOKEN_TTL_MS) {
      return this.tokens;
    }
    const tokCtrl = new AbortController();
    const onParentAbort = () => {
      if (!tokCtrl.signal.aborted) {
        tokCtrl.abort((parentSignal as { reason?: unknown })?.reason ?? "ORBIT_USER_ABORT");
      }
    };
    if (parentSignal) {
      if (parentSignal.aborted) {
        onParentAbort();
        return null;
      }
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
    const tokTimer = setTimeout(() => {
      if (!tokCtrl.signal.aborted) tokCtrl.abort("ORBIT_TOKEN_TIMEOUT");
    }, 20_000);
    try {
      const resp = await this.fetchImpl("https://gemini.google.com/app", {
        method: "GET",
        credentials: "include",
        redirect: "follow",
        signal: tokCtrl.signal,
      });
      if (!resp.ok) return null;
      if (resp.url && resp.url.includes("accounts.google.com")) {
        this.tokens = null;
        return null;
      }
      const html = await Promise.race([
        resp.text(),
        new Promise<never>((_, reject) => {
          if (tokCtrl.signal.aborted) {
            reject(new Error("Token HTML read aborted"));
            return;
          }
          tokCtrl.signal.addEventListener("abort", () => reject(new Error("Token HTML read aborted")), {
            once: true,
          });
        }),
      ]);
      const parsed = extractSessionTokensFromHtml(html);
      if (parsed) {
        this.tokens = parsed;
      }
      return parsed;
    } catch {
      return null;
    } finally {
      clearTimeout(tokTimer);
      if (parentSignal) {
        parentSignal.removeEventListener("abort", onParentAbort);
      }
    }
  }

  public getConversationCid(jobId: string): string | null {
    const ctx = this.activeConversations.get(jobId);
    const cid = ctx?.[0];
    return typeof cid === "string" && cid.trim().length > 2 ? cid.trim() : null;
  }

  /**
   * v1.4.0 Zero-Quota `[cid]` Conversation Reload Recovery:
   * When Gemini Web stalls/drops the SSE stream after already generating the answer server-side,
   * reloading `https://gemini.google.com/app/<cid>` via GET costs ZERO quota and immediately
   * recovers the completed `<blindbox_*>` response!
   */
  public async recoverCompletedResponseFromCid(
    jobId: string,
    delimiterNonce: string
  ): Promise<ZeroDomResult | null> {
    const rawCid = this.getConversationCid(jobId);
    if (!rawCid) return null;
    const slug = rawCid.replace(/^c_/, "");
    if (!slug || slug.length < 4) return null;

    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      if (!ctrl.signal.aborted) ctrl.abort("CID_RELOAD_TIMEOUT");
    }, 15_000);
    try {
      const resp = await this.fetchImpl(`https://gemini.google.com/app/${encodeURIComponent(slug)}`, {
        method: "GET",
        credentials: "include",
        redirect: "follow",
        signal: ctrl.signal,
      });
      if (!resp.ok || (resp.url && resp.url.includes("accounts.google.com"))) {
        return null;
      }
      const html = await resp.text();
      // Refresh session tokens opportunistically from the same zero-quota GET!
      const parsedTok = extractSessionTokensFromHtml(html);
      if (parsedTok) this.tokens = parsedTok;

      // Unescape JSON-encoded angle brackets & quotes embedded inside Gemini SSR payload
      const normalizedHtml = html
        .replace(/\\u003c/gi, "<")
        .replace(/\\u003e/gi, ">")
        .replace(/\\u0026/gi, "&")
        .replace(/\\"/g, '"')
        .replace(/\\n/g, "\n");

      const nonceIdx = normalizedHtml.lastIndexOf(delimiterNonce);
      if (nonceIdx === -1) return null;
      const winStart = Math.max(0, nonceIdx - 2500);
      const winEnd = Math.min(normalizedHtml.length, nonceIdx + 120_000);
      const snippet = normalizedHtml.slice(winStart, winEnd);

      const strict = parseWorkerResponse(snippet, jobId, delimiterNonce, false);
      const parsed =
        strict.kind !== "incomplete"
          ? strict
          : parseWorkerResponse(snippet, jobId, delimiterNonce, true);

      if (parsed.kind === "request") {
        const checksum = await computeSha256Hex(parsed.requestXml);
        return {
          ok: true,
          artifact: parsed.requestXml,
          summary: "- Recovered tool request via zero-quota conversation reload",
          checksum_sha256: checksum,
          result_kind: "request",
          conversationCtx: this.activeConversations.get(jobId) ?? this.lastConversationCtx,
          executed_model: this.lastRequestedModel ?? "Gemini",
          executed_lane: "zero_dom",
        };
      }
      if (parsed.kind === "ops") {
        const checksum = await computeSha256Hex(parsed.opsXml);
        return {
          ok: true,
          artifact: parsed.opsXml,
          summary: parsed.summary || "- Recovered edits via zero-quota conversation reload",
          checksum_sha256: checksum,
          result_kind: "ops",
          conversationCtx: this.activeConversations.get(jobId) ?? this.lastConversationCtx,
          executed_model: this.lastRequestedModel ?? "Gemini",
          executed_lane: "zero_dom",
        };
      }
      if (parsed.kind === "success") {
        const checksum = await computeSha256Hex(parsed.artifact);
        return {
          ok: true,
          artifact: parsed.artifact,
          summary: parsed.summary || "- Recovered answer via zero-quota conversation reload",
          checksum_sha256: checksum,
          result_kind: "artifact",
          conversationCtx: this.activeConversations.get(jobId) ?? this.lastConversationCtx,
          executed_model: this.lastRequestedModel ?? "Gemini",
          executed_lane: "zero_dom",
        };
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  public async executePrompt(params: ZeroDomPromptParams): Promise<ZeroDomResult> {
    await this.ensureLoadedHeaders();
    const effectiveModel = params.requestedModel ?? this.lastRequestedModel;
    let modelKey = normalizeModelKey(effectiveModel);
    // v1.4.0 Per-Turn Same-Model Adaptive Effort: if preferLowEffort is set AND the same model family's
    // `_low` header is ALREADY learned locally, switch at 0ms cost (NEVER crosses Neon <-> Hydrogen and
    // NEVER triggers a DOM tab fallback if `_low` isn't learned yet!).
    if (params.preferLowEffort && (modelKey.endsWith("_high") || modelKey.endsWith("_medium"))) {
      const sameFamilyLow = modelKey.replace(/_(?:high|medium)$/, "_low");
      if (this.learnedHeaders.has(sameFamilyLow)) {
        modelKey = sameFamilyLow;
      }
    }
    const existingCached = this.learnedHeaders.get(modelKey);
    const localNeedsHintUpgrade =
      !existingCached ||
      !isHeaderCompatibleWithModelKey(modelKey, existingCached.header) ||
      (!hasExplicitEffortId(existingCached.header) && hasExplicitEffortId(params.modelHeaderHint));
    if (
      modelKey !== "default" &&
      modelKey !== "auto" &&
      localNeedsHintUpgrade &&
      params.modelHeaderHint &&
      params.modelHeaderHint.trim().length > 0 &&
      isHeaderCompatibleWithModelKey(modelKey, params.modelHeaderHint)
    ) {
      await this.recordLearnedModelHeader(
        effectiveModel || modelKey,
        params.modelHeaderHint,
        params.modelEndpointHint || undefined
      );
    }
    let learned = this.learnedHeaders.get(modelKey);
    if (learned && !isHeaderCompatibleWithModelKey(modelKey, learned.header)) {
      const fixed = synthesizeGeminiModelHeader(modelKey, learned.header, null);
      if (fixed) {
        learned = { ...learned, header: sanitizeGeminiModelHeader(fixed, null, true) };
        this.learnedHeaders.set(modelKey, learned);
      } else {
        learned = undefined;
      }
    }
    if (!learned && expectedGeminiHeaderIds(modelKey) !== null) {
      const tpl = this.findAnyGemini4TemplateHeader(params.modelHeaderHint);
      if (tpl) {
        const derived = synthesizeGeminiModelHeader(modelKey, tpl.header, null);
        if (derived) {
          learned = {
            header: sanitizeGeminiModelHeader(derived, null, true),
            endpointUrl: tpl.endpointUrl || params.modelEndpointHint || undefined,
            updatedAt: Date.now(),
          };
        }
      }
    }
    if (modelKey !== "default" && modelKey !== "auto" && !learned) {
      return {
        ok: false,
        fallbackToTab: true,
        error_code: "MODEL_HEADER_UNLEARNED",
        detail: `Model header not yet cached for ${effectiveModel}; priming once on hidden tab`,
      };
    }

    const controller = new AbortController();
    this.activeAbort = controller;
    const isUserAborted = (): boolean =>
      controller.signal.aborted && (controller.signal as { reason?: unknown }).reason === "ORBIT_USER_ABORT";
    const totalTimeoutMs = params.timeoutMs ?? 180_000;
    const overallDeadline = Date.now() + totalTimeoutMs;
    const overallTimer = setTimeout(() => {
      if (!controller.signal.aborted) controller.abort("ORBIT_TIMEOUT");
    }, totalTimeoutMs);
    const startedAt = Date.now();
    let gotAnyStreamBytes = false;
    let streamBytesTotal = 0;
    let streamFramesTotal = 0;
    let streamThinkingTotal = 0;
    let streamTextTotal = 0;
    let httpStatusSeen = 0;
    let keepaliveOnlyDetected = false;
    const statusPulse = setInterval(() => {
      if (streamTextTotal === 0 && !controller.signal.aborted) {
        const sec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        if (keepaliveOnlyDetected) {
          params.onStatus?.(`⚡ Zero-DOM waiting on Google server… (${sec}s)`);
        } else {
          params.onStatus?.(`⚡ Zero-DOM thinking… (${sec}s)`);
        }
      }
    }, 4_000);

    try {
      const describeHdrIds = (raw?: string | null): string => {
        if (!raw || !raw.trim().startsWith("[")) return "none";
        try {
          const a = JSON.parse(raw.trim());
          if (Array.isArray(a) && a.length > 16) return `[${a[14]},${a[15]}]`;
        } catch {
          // ignore
        }
        return "raw";
      };
      params.onStatus?.(
        `[ZD] start key=${modelKey} hdr=${describeHdrIds(learned?.header)} promptLen=${params.promptText.length}`
      );
      params.onStatus?.("⚡ Zero-DOM connecting…");
      let tokens = await this.refreshSessionTokens(Boolean(params.forceRefreshTokens), controller.signal);
      if (isUserAborted()) {
        return {
          ok: false,
          fallbackToTab: false,
          error_code: "JOB_CANCELLED",
          detail: "Zero-DOM cancelled during token refresh",
        };
      }
      if (!tokens) {
        params.onStatus?.(`[ZD] tok_fail key=${modelKey} t=${Math.round((Date.now() - startedAt) / 1000)}s`);
        return {
          ok: false,
          fallbackToTab: true,
          error_code: "TOKEN_UNAVAILABLE",
          detail: "Could not read Gemini session token via Zero-DOM; falling back to hidden tab",
        };
      }
      params.onStatus?.(
        `[ZD] tok_ok key=${modelKey} bl=${(tokens.bl || "").slice(0, 42)} t=${Math.round((Date.now() - startedAt) / 1000)}s`
      );
      // v3.9.0 Gemini 4 GraphQL Fast-Path Detection:
      // Accounts migrated to `boq_gemini-web-uiserver_*` serve real UI traffic via `executeGraphqlStream`
      // and consistently hang 33s (0 bytes) or refuse legacy `BardChatUi/.../StreamGenerate`.
      // Skip legacy StreamGenerate immediately (0.3s) and route straight to the warm Chrome Tab!
      if ((tokens.bl || "").toLowerCase().startsWith("boq_gemini-web-uiserver")) {
        params.onStatus?.(
          `[ZD] skip_gql_tab_only key=${modelKey} bl=${(tokens.bl || "").slice(0, 42)}`
        );
        return {
          ok: false,
          fallbackToTab: true,
          error_code: "GEMINI4_GRAPHQL_TAB_ONLY",
          detail: `Account uses Gemini 4 GraphQL (${tokens.bl}); routing directly to Chrome Tab`,
        };
      }

      const runRequest = async (tok: GeminiSessionTokens): Promise<Response> => {
        const baseEndpoint = learned?.endpointUrl || DEFAULT_STREAM_ENDPOINT;
        this.reqCounter += 100000;
        const qs = new URLSearchParams();
        if (tok.bl) qs.set("bl", tok.bl);
        if (tok.fsid) qs.set("f.sid", tok.fsid);
        qs.set("hl", "en");
        qs.set("_reqid", String(this.reqCounter));
        qs.set("rt", "c");

        const convCtx = this.activeConversations.get(params.jobId) ?? null;
        const innerPayload = JSON.stringify([[params.promptText], null, convCtx]);
        const fReq = JSON.stringify([null, innerPayload]);
        const body = new URLSearchParams({
          "f.req": fReq,
          at: tok.at,
        }).toString();

        const headers: Record<string, string> = {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          "X-Same-Domain": "1",
        };
        if (learned?.header) {
          headers["x-goog-ext-525001261-jspb"] = sanitizeGeminiModelHeader(
            learned.header,
            tok.bl,
            false
          );
        }

        const reqModelStr = params.requestedModel || "";
        const isDeepThinkingFirstByte =
          /\b(high|max|extended|ultra|carbon|r1|opus)\b/i.test(reqModelStr) ||
          (/\b(neon|pro)\b/i.test(reqModelStr) && !/\b(low|medium)\b/i.test(reqModelStr));
        const fetchWithFirstByteTimeout = async (): Promise<Response> => {
          // v3.9.0 Model-Aware First-Byte Timeout:
          // Deep thinking models (High/Ultra/Opus) may think 150-240s; fast/Low/Medium models
          // (including Neon Low / Helium Low) get a crisp 35s cap so any unsupported StreamGenerate
          // tier fails fast to Chrome Tab instead of burning 270s!
          const firstByteCapMs = isDeepThinkingFirstByte ? 270_000 : 35_000;
          const firstByteMs = Math.min(firstByteCapMs, Math.max(5_000, overallDeadline - Date.now()));
          let fbTimer: ReturnType<typeof setTimeout> | null = null;
          try {
            return await Promise.race([
              this.fetchImpl(`${baseEndpoint}?${qs.toString()}`, {
                method: "POST",
                credentials: "include",
                headers,
                body,
                signal: controller.signal,
              }),
              new Promise<never>((_, reject) => {
                fbTimer = setTimeout(() => {
                  if (!controller.signal.aborted) controller.abort("ORBIT_FIRST_BYTE_TIMEOUT");
                  reject(new Error(`Zero-DOM headers timeout (${Math.round(firstByteMs / 1000)}s)`));
                }, firstByteMs);
              }),
            ]);
          } finally {
            if (fbTimer !== null) clearTimeout(fbTimer);
          }
        };

        return await fetchWithFirstByteTimeout();
      };

      let resp: Response;
      try {
        resp = await runRequest(tokens);
        if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
          const fresh = await this.refreshSessionTokens(true, controller.signal);
          if (isUserAborted()) {
            return {
              ok: false,
              fallbackToTab: false,
              error_code: "JOB_CANCELLED",
              detail: "Zero-DOM cancelled during token re-auth",
            };
          }
          if (!fresh) {
            return {
              ok: false,
              fallbackToTab: true,
              error_code: "HTTP_AUTH_FALLBACK",
              detail: `Zero-DOM HTTP ${resp.status}; falling back to hidden tab`,
            };
          }
          tokens = fresh;
          resp = await runRequest(tokens);
        }
      } catch (err) {
        if (isUserAborted()) {
          return {
            ok: false,
            fallbackToTab: false,
            error_code: "JOB_CANCELLED",
            detail: "Zero-DOM request cancelled by user/recycle",
          };
        }
        return {
          ok: false,
          fallbackToTab: true,
          error_code: "ZERO_DOM_FETCH_ERROR",
          detail: err instanceof Error ? err.message : String(err),
        };
      }

      if (!resp.ok) {
        params.onStatus?.(`⚡ Zero-DOM HTTP ${resp.status} (${modelKey}) — falling back…`);
        return {
          ok: false,
          fallbackToTab: true,
          error_code: `HTTP_${resp.status}`,
          detail: `Zero-DOM StreamGenerate returned HTTP ${resp.status}; falling back to hidden tab`,
        };
      }
      httpStatusSeen = resp.status;
      params.onStatus?.(
        `[ZD] headers key=${modelKey} http=${resp.status} t=${Math.round((Date.now() - startedAt) / 1000)}s`
      );

      let thinkingStartedAt = 0;
      let thinkingEndedAt = 0;
      let lastEmitAt = 0;
      const st = createWrbParseState();

      try {
        const reader = resp.body?.getReader();
        if (!reader) {
          const full = await Promise.race([
            resp.text(),
            new Promise<never>((_, reject) => {
              if (controller.signal.aborted) {
                reject(new Error("ORBIT_ABORTED"));
                return;
              }
              controller.signal.addEventListener("abort", () => reject(new Error("ORBIT_ABORTED")), {
                once: true,
              });
            }),
          ]);
          gotAnyStreamBytes = true;
          feedWrbStreamChunk(st, full);
          flushWrbStream(st);
        } else {
          this.activeReader = reader;
          const decoder = new TextDecoder("utf-8", { fatal: false });
          while (true) {
            if (isUserAborted()) {
              void reader.cancel("ORBIT_USER_ABORT").catch(() => {});
              throw new Error("ORBIT_USER_ABORT");
            }
            const remainingOverall = overallDeadline - Date.now();
            if (remainingOverall <= 0) {
              if (!controller.signal.aborted) controller.abort("ORBIT_TIMEOUT");
              void reader.cancel().catch(() => {});
              throw new Error(`Zero-DOM overall timeout (${Math.round(totalTimeoutMs / 1000)}s)`);
            }
            // v3.7.5 Model-Aware Thinking Allowance on Zero-DOM:
            // Deep thinking models (Neon / Pro / Ultra / High / Max) send a legitimate 44B [{"37":[0]}]
            // keepalive ping at 60s and may stream thinking tokens for 3-5 min on complex prompts.
            // Cap pure thinking with 0 answer chars at 270s (then check 0-quota [cid] & fall back to
            // Chrome Tab where Google's native "Answer now" button finishes the turn cleanly!).
            const reqModelStream = params.requestedModel || "";
            const isDeepThinkingModel =
              /\b(high|max|extended|ultra|carbon|r1|opus)\b/i.test(reqModelStream) ||
              (/\b(neon|pro)\b/i.test(reqModelStream) && !/\b(low|medium)\b/i.test(reqModelStream));
            const zeroFrameLimitMs = isDeepThinkingModel ? 240_000 : 30_000;
            const thinkingNoAnswerLimitMs = isDeepThinkingModel ? 270_000 : 75_000;
            const elapsedMs = Date.now() - startedAt;
            if (
              st.bestText.length === 0 &&
              ((st.framesParsed === 0 && st.thinkingChars === 0 && elapsedMs >= zeroFrameLimitMs) ||
                elapsedMs >= thinkingNoAnswerLimitMs)
            ) {
              void reader.cancel("ORBIT_ZERO_CONTENT_TIMEOUT").catch(() => {});
              break;
            }
            const chunkTimeoutMs = Math.min(
              remainingOverall,
              st.bestText.length === 0
                ? Math.max(15_000, thinkingNoAnswerLimitMs - elapsedMs)
                : isDeepThinkingModel
                  ? 120_000
                  : 35_000
            );
            let readTimer: ReturnType<typeof setTimeout> | null = null;
            let onSigAbort: (() => void) | null = null;
            const chunk = await Promise.race([
              reader.read(),
              new Promise<never>((_, reject) => {
                onSigAbort = () => {
                  void reader.cancel().catch(() => {});
                  reject(new Error(isUserAborted() ? "ORBIT_USER_ABORT" : "ORBIT_TIMEOUT"));
                };
                if (controller.signal.aborted) {
                  onSigAbort();
                  return;
                }
                controller.signal.addEventListener("abort", onSigAbort, { once: true });
                readTimer = setTimeout(() => {
                  if (!controller.signal.aborted) controller.abort("ORBIT_CHUNK_TIMEOUT");
                  void reader.cancel().catch(() => {});
                  reject(
                    new Error(`Zero-DOM stream read inactivity timeout (${Math.round(chunkTimeoutMs / 1000)}s)`)
                  );
                }, chunkTimeoutMs);
              }),
            ]).finally(() => {
              if (readTimer !== null) clearTimeout(readTimer);
              if (onSigAbort !== null) controller.signal.removeEventListener("abort", onSigAbort);
            });
            const { done, value } = chunk;
            if (done) break;
            if (value && value.byteLength > 0) {
              const wasFirstChunk = !gotAnyStreamBytes;
              gotAnyStreamBytes = true;
              streamBytesTotal += value.byteLength;
              const decoded = decoder.decode(value, { stream: true });
              const changed = feedWrbStreamChunk(st, decoded);
              if (wasFirstChunk) {
                params.onStatus?.(
                  `[ZD] chunk1 key=${modelKey} len=${value.byteLength} frames=${st.framesParsed} th=${st.thinkingChars} txt=${st.bestText.length} t=${Math.round((Date.now() - startedAt) / 1000)}s sample=${decoded.replace(/\s+/g, " ").slice(0, 100)}`
                );
              }
              streamFramesTotal = st.framesParsed;
              streamThinkingTotal = st.thinkingChars;
              streamTextTotal = st.bestText.length;
              if (
                streamBytesTotal <= 128 &&
                st.bestText.length === 0 &&
                st.thinkingChars === 0 &&
                /\{\\?"37\\?":\[0\]\}/.test(decoded)
              ) {
                keepaliveOnlyDetected = true;
              } else if (st.bestText.length > 0 || st.thinkingChars > 0) {
                keepaliveOnlyDetected = false;
              }
              const now = Date.now();
              if (st.thinkingChars > 0 && thinkingStartedAt === 0) {
                thinkingStartedAt = startedAt;
              }
              if (st.bestText.length > 0 && thinkingStartedAt > 0 && thinkingEndedAt === 0) {
                thinkingEndedAt = now;
              }
              if (changed && params.onStream && (lastEmitAt === 0 || now - lastEmitAt >= 60)) {
                lastEmitAt = now;
                const preview = sanitizeLiveStreamPreview(st.bestText);
                const isTransientPreview =
                  preview.length < 320 && GEMINI_TRANSIENT_PREVIEW_RE.test(preview);
                const tSec =
                  thinkingStartedAt > 0
                    ? Math.max(1, Math.round(((thinkingEndedAt || now) - thinkingStartedAt) / 1000))
                    : 0;
                if (!isTransientPreview) {
                  params.onStream(
                    preview.slice(0, 60000),
                    st.thinkingChars,
                    preview.length,
                    st.thinkingText.slice(0, 1200),
                    tSec
                  );
                }
              }
            }
          }
          const tail = decoder.decode();
          if (tail) feedWrbStreamChunk(st, tail);
          const flushed = flushWrbStream(st);
          if (flushed && params.onStream && st.bestText.length > 0) {
            const preview = sanitizeLiveStreamPreview(st.bestText);
            const isTransientPreview =
              preview.length < 320 && GEMINI_TRANSIENT_PREVIEW_RE.test(preview);
            const tSec =
              thinkingStartedAt > 0
                ? Math.max(1, Math.round(((thinkingEndedAt || Date.now()) - thinkingStartedAt) / 1000))
                : 0;
            if (!isTransientPreview) {
              params.onStream(
                preview.slice(0, 60000),
                st.thinkingChars,
                preview.length,
                st.thinkingText.slice(0, 1200),
                tSec
              );
            }
          }
        }
      } catch (err) {
        if (isUserAborted()) {
          return {
            ok: false,
            fallbackToTab: false,
            error_code: "JOB_CANCELLED",
            detail: "Zero-DOM stream cancelled by user/recycle",
          };
        }
        // v1.4.0 Zero-Quota [cid] Reload Recovery before falling back!
        if (st.conversationCtx) {
          this.activeConversations.set(params.jobId, st.conversationCtx);
          this.lastConversationCtx = st.conversationCtx;
        }
        if (this.getConversationCid(params.jobId)) {
          params.onStatus?.("⚡ Stream stalled — reloading conversation (0 quota)…");
          const recovered = await this.recoverCompletedResponseFromCid(
            params.jobId,
            params.delimiterNonce
          );
          if (recovered && recovered.ok) {
            return recovered;
          }
        }
        if (st.framesParsed === 0 && st.thinkingChars === 0 && params.forceRefreshTokens) {
          void this.evictLearnedModelHeader(modelKey);
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        params.onStatus?.(
          `[ZD] stream_err key=${modelKey} http=${httpStatusSeen} bytes=${streamBytesTotal} frames=${streamFramesTotal} th=${streamThinkingTotal} txt=${streamTextTotal} t=${Math.round((Date.now() - startedAt) / 1000)}s err=${errMsg.slice(0, 80)}`
        );
        return {
          ok: false,
          fallbackToTab: true,
          error_code: "ZERO_DOM_STREAM_ERROR",
          detail: errMsg,
        };
      }

      if (isUserAborted()) {
        return {
          ok: false,
          fallbackToTab: false,
          error_code: "JOB_CANCELLED",
          detail: "Zero-DOM request cancelled by user/recycle",
        };
      }

      const rawText = st.bestText
        .replace(/^\s*https?:\/\/googleusercontent\.com\/lmdx_content\/\S+\s*$/gim, "")
        .replace(/\s*https?:\/\/googleusercontent\.com\/lmdx_content\/\S+/gi, "")
        .trim();
      params.onStatus?.(
        `[ZD] eof key=${modelKey} http=${httpStatusSeen} bytes=${streamBytesTotal} frames=${streamFramesTotal} th=${streamThinkingTotal} txt=${rawText.length} t=${Math.round((Date.now() - startedAt) / 1000)}s preview=${rawText.replace(/\s+/g, " ").slice(0, 120)}`
      );
      if (!rawText) {
        if (st.conversationCtx) {
          this.activeConversations.set(params.jobId, st.conversationCtx);
          this.lastConversationCtx = st.conversationCtx;
        }
        if (this.getConversationCid(params.jobId)) {
          params.onStatus?.("⚡ Checking conversation [cid] for finished answer (0 quota)…");
          const recovered = await this.recoverCompletedResponseFromCid(
            params.jobId,
            params.delimiterNonce
          );
          if (recovered && recovered.ok) {
            return recovered;
          }
        }
        if (st.thinkingChars === 0) {
          void this.evictLearnedModelHeader(modelKey);
        }
        return {
          ok: false,
          fallbackToTab: true,
          error_code: "ZERO_DOM_EMPTY",
          detail: "Zero-DOM response stream had 0 candidate chars; falling back to hidden tab",
        };
      }

      if (st.conversationCtx) {
        this.activeConversations.set(params.jobId, st.conversationCtx);
        this.lastConversationCtx = st.conversationCtx;
        if (effectiveModel) {
          this.lastRequestedModel = effectiveModel;
        }
      }

      // Parse with exact same strict -> relaxed -> Markdown rescue contract as DOM completionDetector!
      const strict = parseWorkerResponse(rawText, params.jobId, params.delimiterNonce, false);
      const parsed =
        strict.kind !== "incomplete"
          ? strict
          : parseWorkerResponse(rawText, params.jobId, params.delimiterNonce, true);

      if (parsed.kind === "error") {
        return {
          ok: false,
          fallbackToTab: false,
          error_code: parsed.code,
          detail: parsed.detail,
        };
      }
      const executedModelLabel = describeExecutedZeroDomModel(modelKey, effectiveModel);
      if (parsed.kind === "request") {
        const checksum = await computeSha256Hex(parsed.requestXml);
        return {
          ok: true,
          artifact: parsed.requestXml,
          summary: "- Requested additional context",
          checksum_sha256: checksum,
          result_kind: "request",
          conversationCtx: st.conversationCtx,
          executed_model: executedModelLabel,
          executed_lane: "zero_dom",
        };
      }
      if (parsed.kind === "ops") {
        const checksum = await computeSha256Hex(parsed.opsXml);
        return {
          ok: true,
          artifact: parsed.opsXml,
          summary: parsed.summary,
          checksum_sha256: checksum,
          result_kind: "ops",
          conversationCtx: st.conversationCtx,
          executed_model: executedModelLabel,
          executed_lane: "zero_dom",
        };
      }
      if (parsed.kind === "success") {
        const checksum = await computeSha256Hex(parsed.artifact);
        return {
          ok: true,
          artifact: parsed.artifact,
          summary: parsed.summary,
          checksum_sha256: checksum,
          result_kind: "artifact",
          conversationCtx: st.conversationCtx,
          executed_model: executedModelLabel,
          executed_lane: "zero_dom",
        };
      }

      // Reject transient Gemini server errors & soft-refusal hiccups (same coverage as completionDetector.ts)
      if (
        rawText.length < 320 &&
        (GEMINI_TRANSIENT_PREVIEW_RE.test(rawText) ||
          /(i'm having a hard time fulfilling your request|can i help you with something else instead)/i.test(
            rawText
          ))
      ) {
        this.activeConversations.delete(params.jobId);
        this.lastConversationCtx = null;
        this.tokens = null;
        // v3.7.0: Only evict learned model header if we ALREADY retried with fresh tokens & fresh UUID;
        // preserving it on the first transient hiccup lets Fast Self-Heal retry on Zero-DOM in ~10s.
        if (params.forceRefreshTokens) {
          void this.evictLearnedModelHeader(modelKey);
        }
        return {
          ok: false,
          fallbackToTab: true,
          error_code: "GEMINI_TRANSIENT_ERROR",
          detail: `Gemini returned transient error in Zero-DOM: "${rawText.slice(0, 120)}"`,
        };
      }

      // Truncated massive <blindbox_ops>/<file_write> (>10 KB cut off before closing tag):
      // pass directly to Daemon's truncation-recovery guard instead of wasting 3 min retrying on a Chrome tab!
      if (
        rawText.length > 10_000 &&
        /<(?:blindbox_ops|file_write)\b/i.test(rawText) &&
        !/<\/blindbox_ops>/i.test(rawText)
      ) {
        const checksum = await computeSha256Hex(rawText);
        return {
          ok: true,
          artifact: rawText,
          summary: "",
          checksum_sha256: checksum,
          result_kind: "artifact",
          conversationCtx: st.conversationCtx,
        };
      }

      // Clean Markdown fallback if HTTP EOF completed without XML wrapper (and not a partial tool call)
      if (!/<blindbox_(?:ops|request)\b/i.test(rawText)) {
        const rescued = sanitizeLiveStreamPreview(rawText);
        if (rescued.length > 0) {
          const checksum = await computeSha256Hex(rescued);
          return {
            ok: true,
            artifact: rescued,
            summary: "",
            checksum_sha256: checksum,
            result_kind: "artifact",
            conversationCtx: st.conversationCtx,
          };
        }
      }

      return {
        ok: false,
        fallbackToTab: true,
        error_code: "ZERO_DOM_INCOMPLETE",
        detail: "Zero-DOM response did not match protocol; falling back to hidden tab",
      };
    } finally {
      clearTimeout(overallTimer);
      clearInterval(statusPulse);
      if (this.activeAbort === controller) this.activeAbort = null;
      this.activeReader = null;
    }
  }
}
