/**
 * Extensible Multi-Provider Registry & Adapter Contract (`v1.1.0`).
 *
 * OrbitAgents prioritizes genuine commercial Google Chrome + Gemini today,
 * while cleanly reserving typed provider hooks so Claude Pro (`claude.ai`),
 * DeepSeek (`chat.deepseek.com`), and ChatGPT (`chatgpt.com`) can drop in
 * without refactoring the Local Daemon, Blindbox XML Protocol, or VS Code UI.
 */

import { DiscoveredModel, JobResultKind, QuotaInfo } from "./protocol";

export type ProviderId = "gemini" | "claude" | "deepseek" | "chatgpt" | "custom";
export type SemanticModelTier = "auto" | "fast" | "pro" | "ultra" | "custom";
export type EffortLevel =
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "extended"
  | "standard";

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
    defaultModels: ["Helium", "Neon", "Carbon", "Auto"],
  },
  claude: {
    id: "claude",
    displayName: "Anthropic Claude",
    baseUrl: "https://claude.ai/new",
    urlPatterns: ["*://claude.ai/*"],
    enabled: true,
    planned: false,
    supportsZeroDom: false,
    supportsThinkingStream: true,
    defaultModels: ["Claude Sonnet 4", "Claude Opus 4", "Claude Haiku"],
  },
  deepseek: {
    id: "deepseek",
    displayName: "DeepSeek Chat",
    baseUrl: "https://chat.deepseek.com/",
    urlPatterns: ["*://chat.deepseek.com/*"],
    enabled: true,
    planned: false,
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

export function resolveSemanticTier(raw?: string | null): SemanticModelTier {
  const c = (raw ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!c) return "custom";
  if (
    /\b(helium|heli|hydrogen|everyday help|everyday|flash)\b/i.test(c) ||
    c.includes("trợ giúp hằng ngày") ||
    c.includes("hỗ trợ hằng ngày") ||
    c.includes("trợ giúp hàng ngày") ||
    c.includes("hàng ngày") ||
    c.includes("hằng ngày")
  ) {
    return "fast";
  }
  if (
    /\b(neon|deeper analysis|deeper|2\.5 pro)\b/i.test(c) ||
    c.includes("phân tích chuyên sâu") ||
    c.includes("phân tích sâu")
  ) {
    return "pro";
  }
  if (
    /\b(carbon|ultra|code\s*&\s*complex)\b/i.test(c) ||
    c.includes("lập trình")
  ) {
    return "ultra";
  }
  if (
    c === "auto" ||
    c === "gemini auto" ||
    c === "tự động" ||
    c.startsWith("auto ") ||
    c.startsWith("tự động ") ||
    (c.includes("auto") && c.includes("adapts")) ||
    c.includes("thích ứng")
  ) {
    return "auto";
  }
  if (
    /\bpro\b/i.test(c) &&
    !/\bpro\s+plan\b/i.test(c) &&
    !/(claude|sonnet|opus|haiku|fable|deepseek)/i.test(c)
  ) {
    return "pro";
  }
  return "custom";
}

export function parseModelEffort(raw?: string | null): EffortLevel | null {
  const s = (raw ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!s) return null;
  if (/\((?:x-?high|extra\s*high)\)|\b(x-?high|extra\s*high|cực\s*cao)\b/i.test(s)) {
    return "xhigh";
  }
  if (/\(minimal\)|\b(minimal|tối\s*thiểu)\b/i.test(s)) {
    return "minimal";
  }
  if (/\(max\)|\b(max|tối\s*đa)\b/i.test(s)) {
    return "max";
  }
  if (/\(extended(?:\s*thinking)?\)|\bextended(?:\s*thinking)?\b/i.test(s)) {
    return "extended";
  }
  if (/\(standard\)|\bstandard\b/i.test(s)) {
    return "standard";
  }
  if (/\(low\)|\blow\b|thấp|fast and efficient|nhanh và hiệu quả/i.test(s)) {
    return "low";
  }
  if (/\(medium\)|\(med\)|\bmedium\b|\bmed\b|trung bình|balanced depth|cân bằng/i.test(s)) {
    return "medium";
  }
  if (/\(high\)|\bhigh\b|\bcao\b|extra thorough|kỹ lưỡng|rất kỹ/i.test(s)) {
    return "high";
  }
  return null;
}

export function canonicalEffortLabel(effort: EffortLevel | null): string | null {
  switch (effort) {
    case "minimal":
      return "Minimal";
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
    case "xhigh":
      return "XHigh";
    case "max":
      return "Max";
    case "extended":
      return "Extended";
    case "standard":
      return "Standard";
    default:
      return null;
  }
}

export function defaultEffortsForModel(
  provider: ProviderId,
  tier: SemanticModelTier,
  cleanName?: string
): string[] {
  const lowName = (cleanName ?? "").toLowerCase();
  if (provider === "deepseek") {
    return [];
  }
  if (provider === "claude") {
    if (tier === "fast" || lowName.includes("haiku")) return [];
    if (tier === "ultra" || lowName.includes("opus")) {
      return ["Low", "Medium", "High", "Max"];
    }
    return ["Low", "Medium", "High"];
  }
  if (provider === "gemini") {
    if (tier === "auto" || tier === "ultra") return [];
    if (tier === "fast" || tier === "pro") {
      return ["Low", "Medium", "High"];
    }
  }
  return [];
}

export function canonicalAliasesForTier(tier: SemanticModelTier): string[] {
  switch (tier) {
    case "auto":
      return ["Auto", "Gemini Auto", "Tự động", "Adapts to your needs"];
    case "fast":
      return ["Helium", "4 Hydrogen", "Hydrogen", "Everyday help", "Trợ giúp hằng ngày"];
    case "pro":
      return ["Neon", "4 Neon", "Deeper analysis", "Phân tích chuyên sâu", "Phân tích sâu"];
    case "ultra":
      return ["Carbon", "4 Carbon", "Code & complex"];
    default:
      return [];
  }
}

export function buildCanonicalModelSlug(provider: ProviderId, name: string, tier: SemanticModelTier): string {
  if (provider === "gemini" && tier !== "custom") {
    return `gemini:${tier}`;
  }
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${provider}:${slug || "model"}`;
}

export function stripEffortSuffix(raw: string): string {
  return raw
    .replace(
      /\s*\((?:minimal|low|medium|med|high|x-?high|extra\s*high|max|extended|standard|tối\s*thiểu|thấp|trung bình|cao|cực\s*cao|tối\s*đa)\)\s*$/i,
      ""
    )
    .replace(
      /\s+(?:minimal|low|medium|med|high|x-?high|max|extended|standard|thấp|trung bình|cao)\s*$/i,
      ""
    )
    .replace(/\s+/g, " ")
    .trim();
}

export function buildDefaultDiscoveredModel(
  provider: ProviderId,
  rawName: string,
  opts: {
    subtitle?: string | null;
    supportsEffort?: boolean;
    efforts?: string[];
    selected?: boolean;
    locked?: boolean;
  } = {}
): DiscoveredModel {
  const cleanName = stripEffortSuffix(rawName) || rawName.trim();
  const tier = resolveSemanticTier(cleanName);
  const efforts = opts.efforts ?? defaultEffortsForModel(provider, tier, cleanName);
  const supportsEffort = opts.supportsEffort ?? efforts.length > 0;
  return {
    id: buildCanonicalModelSlug(provider, cleanName, tier),
    provider,
    name: cleanName,
    display_name: cleanName,
    subtitle: opts.subtitle ?? (
      tier === "fast"
        ? "Everyday help"
        : tier === "pro"
          ? "Deeper analysis"
          : tier === "auto"
            ? "Adapts to your needs"
            : null
    ),
    tier,
    supports_effort: supportsEffort,
    efforts: supportsEffort ? efforts : [],
    aliases: canonicalAliasesForTier(tier),
    locked: opts.locked ?? false,
    selected: opts.selected ?? false,
  };
}

export function detectProviderFromUrl(url?: string | null): ProviderId {
  const lower = (url || "").trim().toLowerCase();
  if (!lower || lower.startsWith("about:") || lower.includes("gemini.google.com")) return "gemini";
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
