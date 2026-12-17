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
import { JobResultKind } from "../shared/protocol";
import {
  createWrbParseState,
  feedWrbStreamChunk,
  flushWrbStream,
} from "../content/netTap";

const DEFAULT_STREAM_ENDPOINT =
  "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate";
const MODEL_HEADERS_STORAGE_KEY = "orbit_zero_dom_model_headers_v1";
const TOKEN_TTL_MS = 12 * 60 * 1000;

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
    }
  | {
      ok: false;
      fallbackToTab: boolean;
      error_code: string;
      detail: string;
    };

export function normalizeModelKey(raw?: string | null): string {
  const s = (raw ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!s || s === "follow" || s === "global") return "default";
  if (s === "auto" || s === "gemini auto" || s === "tự động") return "auto";
  const isLow = /\(low\)|\blow\b|thấp/i.test(s);
  const isMed = /\(medium\)|\(med\)|\bmedium\b|trung bình/i.test(s);
  const isHigh = /\(high\)|\bhigh\b|\bcao\b/i.test(s);
  const effort = isLow ? "low" : isMed ? "medium" : isHigh ? "high" : "default";
  if (s.includes("neon")) return `4_neon_${effort}`;
  if (s.includes("hydrogen")) return `4_hydrogen_${effort}`;
  if (s.includes("carbon")) return "4_carbon";
  return s;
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

export class ZeroDomClient {
  private tokens: GeminiSessionTokens | null = null;
  private learnedHeaders = new Map<string, LearnedModelHeader>();
  private loadedStorage = false;
  private activeConversations = new Map<string, [string, string, string]>();
  private lastConversationCtx: [string, string, string] | null = null;
  private lastRequestedModel: string | null = null;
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
        for (const [k, v] of Object.entries(raw as Record<string, LearnedModelHeader>)) {
          if (v && typeof v.header === "string" && v.header.length > 0) {
            this.learnedHeaders.set(k, v);
          }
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
    await this.ensureLoadedHeaders();
    this.learnedHeaders.set(key, {
      header: header.trim(),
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

  public hasConversation(jobId: string): boolean {
    return this.activeConversations.has(jobId) || this.lastConversationCtx !== null;
  }

  public getLastRequestedModel(): string | null {
    return this.lastRequestedModel;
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

  public async canHandleModel(requestedModel?: string | null): Promise<boolean> {
    await this.ensureLoadedHeaders();
    const key = normalizeModelKey(requestedModel);
    // Default/Auto works without a specific model header; specific Gemini 4 models require
    // a live-learned x-goog-ext-525001261-jspb header so we NEVER silently run the wrong model!
    if (key === "default" || key === "auto") return true;
    return this.learnedHeaders.has(key);
  }

  public async refreshSessionTokens(force = false): Promise<GeminiSessionTokens | null> {
    if (!force && this.tokens && Date.now() - this.tokens.fetchedAt < TOKEN_TTL_MS) {
      return this.tokens;
    }
    try {
      const resp = await this.fetchImpl("https://gemini.google.com/app", {
        method: "GET",
        credentials: "include",
        redirect: "follow",
      });
      if (!resp.ok) return null;
      if (resp.url && resp.url.includes("accounts.google.com")) {
        this.tokens = null;
        return null;
      }
      const html = await resp.text();
      const parsed = extractSessionTokensFromHtml(html);
      if (parsed) {
        this.tokens = parsed;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  public async executePrompt(params: ZeroDomPromptParams): Promise<ZeroDomResult> {
    await this.ensureLoadedHeaders();
    const effectiveModel = params.requestedModel ?? this.lastRequestedModel;
    const modelKey = normalizeModelKey(effectiveModel);
    const learned = this.learnedHeaders.get(modelKey);
    if (modelKey !== "default" && modelKey !== "auto" && !learned) {
      return {
        ok: false,
        fallbackToTab: true,
        error_code: "MODEL_HEADER_UNLEARNED",
        detail: `Model header not yet cached for ${effectiveModel}; priming once on hidden tab`,
      };
    }

    params.onStatus?.("⚡ Zero-DOM connecting…");
    let tokens = await this.refreshSessionTokens(false);
    if (!tokens) {
      return {
        ok: false,
        fallbackToTab: true,
        error_code: "TOKEN_UNAVAILABLE",
        detail: "Could not read Gemini session token via Zero-DOM; falling back to hidden tab",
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

      const convCtx = this.activeConversations.get(params.jobId) ?? this.lastConversationCtx ?? null;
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
        headers["x-goog-ext-525001261-jspb"] = learned.header;
      }

      const controller = new AbortController();
      const timeoutMs = params.timeoutMs ?? 180_000;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        return await this.fetchImpl(`${baseEndpoint}?${qs.toString()}`, {
          method: "POST",
          credentials: "include",
          headers,
          body,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    };

    let resp: Response;
    try {
      resp = await runRequest(tokens);
      if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
        // Refresh SNlM0e token once in case it rotated
        const fresh = await this.refreshSessionTokens(true);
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
      return {
        ok: false,
        fallbackToTab: true,
        error_code: "ZERO_DOM_FETCH_ERROR",
        detail: err instanceof Error ? err.message : String(err),
      };
    }

    if (!resp.ok) {
      return {
        ok: false,
        fallbackToTab: true,
        error_code: `HTTP_${resp.status}`,
        detail: `Zero-DOM StreamGenerate returned HTTP ${resp.status}; falling back to hidden tab`,
      };
    }

    const startedAt = Date.now();
    let thinkingStartedAt = 0;
    let thinkingEndedAt = 0;
    let lastEmitAt = 0;
    const st = createWrbParseState();

    try {
      const reader = resp.body?.getReader();
      if (!reader) {
        const full = await resp.text();
        feedWrbStreamChunk(st, full);
        flushWrbStream(st);
      } else {
        const decoder = new TextDecoder("utf-8", { fatal: false });
        const chunkTimeoutMs = Math.min(params.timeoutMs ?? 180_000, 90_000);
        while (true) {
          let readTimer: ReturnType<typeof setTimeout> | null = null;
          const chunk = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => {
              readTimer = setTimeout(() => {
                void reader.cancel().catch(() => {});
                reject(new Error(`Zero-DOM stream read inactivity timeout (${Math.round(chunkTimeoutMs / 1000)}s)`));
              }, chunkTimeoutMs);
            }),
          ]).finally(() => {
            if (readTimer !== null) clearTimeout(readTimer);
          });
          const { done, value } = chunk;
          if (done) break;
          if (value && value.byteLength > 0) {
            const decoded = decoder.decode(value, { stream: true });
            const changed = feedWrbStreamChunk(st, decoded);
            const now = Date.now();
            if (st.thinkingChars > 0 && thinkingStartedAt === 0) {
              thinkingStartedAt = startedAt;
            }
            if (st.bestText.length > 0 && thinkingStartedAt > 0 && thinkingEndedAt === 0) {
              thinkingEndedAt = now;
            }
            if (changed && params.onStream && now - lastEmitAt >= 280) {
              lastEmitAt = now;
              const preview = sanitizeLiveStreamPreview(st.bestText);
              const tSec =
                thinkingStartedAt > 0
                  ? Math.max(1, Math.round(((thinkingEndedAt || now) - thinkingStartedAt) / 1000))
                  : 0;
              params.onStream(
                preview.slice(0, 4000),
                st.thinkingChars,
                preview.length,
                st.thinkingText.slice(0, 1200),
                tSec
              );
            }
          }
        }
        const tail = decoder.decode();
        if (tail) feedWrbStreamChunk(st, tail);
        flushWrbStream(st);
      }
    } catch (err) {
      return {
        ok: false,
        fallbackToTab: true,
        error_code: "ZERO_DOM_STREAM_ERROR",
        detail: err instanceof Error ? err.message : String(err),
      };
    }

    const rawText = st.bestText.trim();
    if (!rawText) {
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
    if (parsed.kind === "request") {
      const checksum = await computeSha256Hex(parsed.requestXml);
      return {
        ok: true,
        artifact: parsed.requestXml,
        summary: "- Requested additional context",
        checksum_sha256: checksum,
        result_kind: "request",
        conversationCtx: st.conversationCtx,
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
      };
    }

    // Reject transient Gemini server errors ("I encountered an error doing what you asked. Could you try again?")
    if (
      rawText.length < 260 &&
      /(i encountered an error doing what you asked|something went wrong\.?\s*(?:please )?try again|an error occurred\.?\s*(?:please )?try again|đã xảy ra lỗi|không thể xử lý yêu cầu)/i.test(
        rawText
      )
    ) {
      return {
        ok: false,
        fallbackToTab: true,
        error_code: "GEMINI_TRANSIENT_ERROR",
        detail: `Gemini returned transient error in Zero-DOM: "${rawText.slice(0, 120)}"`,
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
  }
}
