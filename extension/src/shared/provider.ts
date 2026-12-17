/**
 * Extensible Multi-Provider Registry & Adapter Contract (`v1.1.0`).
 *
 * OrbitAgents prioritizes genuine commercial Google Chrome + Gemini today,
 * while cleanly reserving typed provider hooks so Claude Pro (`claude.ai`),
 * DeepSeek (`chat.deepseek.com`), and ChatGPT (`chatgpt.com`) can drop in
 * without refactoring the Local Daemon, Blindbox XML Protocol, or VS Code UI.
 */

import { JobResultKind, QuotaInfo } from "./protocol";

export type ProviderId = "gemini" | "claude" | "deepseek" | "chatgpt" | "custom";

export interface ProviderSpec {
  id: ProviderId;
  displayName: string;
  baseUrl: string;
  urlPatterns: string[];
  enabled: boolean;
  planned: boolean;
  supportsZeroDom: boolean;
  supportsThinkingStream: boolean;
  defaultModels: string[];
}

export interface ZeroDomProviderResult {
  ok: boolean;
  fallbackToTab: boolean;
  artifact?: string;
  summary?: string;
  checksum_sha256?: string;
  result_kind?: JobResultKind;
  error_code?: string;
  detail?: string;
  conversationCtx?: [string, string, string] | null;
}

export interface ProviderAdapter {
  readonly spec: ProviderSpec;
  matchesUrl(url: string): boolean;
  probeQuota?(): Promise<QuotaInfo | null>;
  abortActive?(): void;
}

export const PROVIDER_REGISTRY: Readonly<Record<Exclude<ProviderId, "custom">, ProviderSpec>> = {
  gemini: {
    id: "gemini",
    displayName: "Google Gemini",
    baseUrl: "https://gemini.google.com/app",
    urlPatterns: ["*://gemini.google.com/*"],
    enabled: true,
    planned: false,
    supportsZeroDom: true,
    supportsThinkingStream: true,
    defaultModels: ["4 Neon", "4 Hydrogen", "4 Carbon", "Auto"],
  },
  claude: {
    id: "claude",
    displayName: "Anthropic Claude",
    baseUrl: "https://claude.ai/new",
    urlPatterns: ["*://claude.ai/*"],
    enabled: false,
    planned: true,
    supportsZeroDom: true,
    supportsThinkingStream: true,
    defaultModels: ["Claude Opus 4", "Claude Sonnet 4", "Claude Haiku"],
  },
  deepseek: {
    id: "deepseek",
    displayName: "DeepSeek Chat",
    baseUrl: "https://chat.deepseek.com/",
    urlPatterns: ["*://chat.deepseek.com/*"],
    enabled: false,
    planned: true,
    supportsZeroDom: false,
    supportsThinkingStream: true,
    defaultModels: ["DeepSeek R1", "DeepSeek V3"],
  },
  chatgpt: {
    id: "chatgpt",
    displayName: "OpenAI ChatGPT",
    baseUrl: "https://chatgpt.com/",
    urlPatterns: ["*://chatgpt.com/*"],
    enabled: false,
    planned: true,
    supportsZeroDom: false,
    supportsThinkingStream: true,
    defaultModels: ["GPT-5", "o3"],
  },
};

export function detectProviderFromUrl(url?: string | null): ProviderId {
  const lower = (url || "").trim().toLowerCase();
  if (!lower || lower.includes("gemini.google.com")) return "gemini";
  if (lower.includes("claude.ai")) return "claude";
  if (lower.includes("deepseek.com")) return "deepseek";
  if (lower.includes("chatgpt.com") || lower.includes("chat.openai.com")) return "chatgpt";
  return "custom";
}

export function getProviderSpec(id: ProviderId): ProviderSpec {
  if (id === "custom") {
    return {
      id: "custom",
      displayName: "Custom Web Chat",
      baseUrl: "https://gemini.google.com/app",
      urlPatterns: [],
      enabled: false,
      planned: true,
      supportsZeroDom: false,
      supportsThinkingStream: false,
      defaultModels: [],
    };
  }
  return PROVIDER_REGISTRY[id];
}

export function listActiveProviders(): ProviderSpec[] {
  return Object.values(PROVIDER_REGISTRY).filter((p) => p.enabled);
}
