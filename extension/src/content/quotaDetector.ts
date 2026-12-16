import { ExternalSelectorConfig, QuotaInfo, QuotaStatus } from "../shared/protocol";
import {
  DEFAULT_EXTERNAL_SELECTORS,
  extractCleanButtonText,
  findModelPickerElement,
  isAutoModelLabel,
} from "./domAdapter";

const EXHAUSTED_PATTERNS = [
  "you've reached your limit",
  "you have reached your limit",
  "reached your usage limit",
  "reached the usage limit",
  "limit reached",
  "quota exceeded",
  "too many requests",
  "temporarily reached",
  "upgrade to continue",
  "bạn đã đạt đến giới hạn",
  "đã đạt đến giới hạn",
  "đạt giới hạn",
  "hết hạn mức",
  "vượt quá giới hạn",
  "quá nhiều yêu cầu",
];

const RESET_PATTERNS: RegExp[] = [
  /resets?\s+(?:at|in)\s+([^.,;\n]+)/i,
  /try again\s+(?:at|in|after)\s+([^.,;\n]+)/i,
  /available again\s+(?:at|in)\s+([^.,;\n]+)/i,
  /đặt lại\s+(?:lúc|sau)\s+([^.,;\n]+)/i,
  /thử lại\s+(?:lúc|sau)\s+([^.,;\n]+)/i,
  /làm mới\s+(?:lúc|sau)\s+([^.,;\n]+)/i,
];

function extractResetAt(text: string): string | null {
  for (const re of RESET_PATTERNS) {
    const m = text.match(re);
    if (m && m[1]) {
      return m[1].trim().slice(0, 64);
    }
  }
  return null;
}

function deriveStatus(
  remainingPercent: number | null,
  remainingRequests: number | null,
  exhaustedFlag: boolean
): QuotaStatus {
  if (exhaustedFlag || remainingPercent === 0 || remainingRequests === 0) {
    return "EXHAUSTED";
  }
  if (remainingPercent !== null && remainingPercent <= 25) {
    return "LOW";
  }
  if (remainingRequests !== null && remainingRequests <= 5) {
    return "LOW";
  }
  return "OK";
}

export function parseQuotaFromText(
  rawText: string,
  tierHint: string | null = null
): QuotaInfo | null {
  const cleaned = rawText.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;

  const lower = cleaned.toLowerCase();
  const nowIso = new Date().toISOString();
  const resetAt = extractResetAt(cleaned);

  const isExhausted = EXHAUSTED_PATTERNS.some((p) => lower.includes(p));
  if (isExhausted) {
    return {
      status: "EXHAUSTED",
      remaining_percent: 0,
      remaining_requests: 0,
      limit_requests: null,
      used_in_window: 0,
      reset_at: resetAt,
      plan_tier: tierHint,
      active_model: null,
      source: "dom_signal",
      raw_label: cleaned.slice(0, 120),
      updated_at: nowIso,
    };
  }

  // Percentage pattern: e.g. "85% remaining", "20% còn lại"
  const pctMatch = cleaned.match(/(\d{1,3})\s*%\s*(?:remaining|left|còn lại)/i);
  if (pctMatch) {
    const pct = Math.max(0, Math.min(100, Number(pctMatch[1])));
    return {
      status: deriveStatus(pct, null, false),
      remaining_percent: pct,
      remaining_requests: null,
      limit_requests: null,
      used_in_window: 0,
      reset_at: resetAt,
      plan_tier: tierHint,
      active_model: null,
      source: "dom_signal",
      raw_label: cleaned.slice(0, 120),
      updated_at: nowIso,
    };
  }

  // Ratio pattern: e.g. "12/50 used", "40/50 remaining", "12/50 lượt đã dùng"
  const ratioMatch = cleaned.match(
    /(\d{1,5})\s*\/\s*(\d{1,5})(?:\s*(?:prompts?|messages?|requests?|uses?|lượt|câu hỏi))?(?:\s*(used|remaining|left|đã dùng|còn lại))?/i
  );
  if (ratioMatch) {
    const first = Number(ratioMatch[1]);
    const total = Math.max(1, Number(ratioMatch[2]));
    const suffix = (ratioMatch[3] ?? "").toLowerCase();
    const isRemainingExplicit =
      suffix.includes("remaining") ||
      suffix.includes("left") ||
      suffix.includes("còn lại") ||
      lower.includes("remaining") ||
      lower.includes("left") ||
      lower.includes("còn lại");

    const remaining = isRemainingExplicit
      ? Math.max(0, Math.min(total, first))
      : Math.max(0, total - Math.min(total, first));
    const used = Math.max(0, total - remaining);
    const pct = Math.round((remaining / total) * 1000) / 10;

    return {
      status: deriveStatus(pct, remaining, remaining === 0),
      remaining_percent: pct,
      remaining_requests: remaining,
      limit_requests: total,
      used_in_window: used,
      reset_at: resetAt,
      plan_tier: tierHint,
      active_model: null,
      source: "dom_signal",
      raw_label: cleaned.slice(0, 120),
      updated_at: nowIso,
    };
  }

  // Count remaining pattern: e.g. "4 prompts remaining", "15 lượt còn lại"
  const countMatch = cleaned.match(
    /(\d{1,5})\s*(?:prompts?|messages?|requests?|uses?|lượt|câu hỏi)\s*(?:remaining|left|còn lại)/i
  );
  if (countMatch) {
    const remaining = Math.max(0, Number(countMatch[1]));
    return {
      status: deriveStatus(null, remaining, remaining === 0),
      remaining_percent: null,
      remaining_requests: remaining,
      limit_requests: null,
      used_in_window: 0,
      reset_at: resetAt,
      plan_tier: tierHint,
      active_model: null,
      source: "dom_signal",
      raw_label: cleaned.slice(0, 120),
      updated_at: nowIso,
    };
  }

  return null;
}

export function detectPlanTier(
  doc: Document,
  cfg: ExternalSelectorConfig = DEFAULT_EXTERNAL_SELECTORS
): string | null {
  const selectors = [
    ...(cfg.tierBadgeSelectors ?? DEFAULT_EXTERNAL_SELECTORS.tierBadgeSelectors ?? []),
    "bard-sidenav footer",
    "side-navigation-content",
    ".sidenav-footer",
    ".account-badge",
    "[data-test-id*='tier' i]",
    "[data-test-id*='plan' i]",
    "nav",
    "aside",
  ];
  for (const sel of selectors) {
    try {
      const els = doc.querySelectorAll<HTMLElement>(sel);
      for (const el of els) {
        if (el.closest("model-response, message-content, [data-blindbox-responses]")) continue;
        const txt = ((el.textContent ?? "") + " " + (el.getAttribute("aria-label") ?? ""))
          .trim()
          .toLowerCase();
        if (!txt || txt.length > 260) continue;
        if (/\bultra\b/.test(txt)) return "Gemini Ultra";
        if (/\badvanced\b/.test(txt)) return "Gemini Advanced";
        if (/\bpro\b/.test(txt) && !txt.includes("upgrade to pro") && !txt.includes("nâng cấp")) {
          return "Gemini Pro";
        }
        if (txt.includes("upgrade to") || txt.includes("nâng cấp") || /\bfree\b/.test(txt)) {
          return "Gemini Free";
        }
      }
    } catch {
      // ignore invalid selector
    }
  }
  return null;
}

function queryMatchingElements(doc: Document, selectors: string[]): HTMLElement[] {
  const results: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  for (const sel of selectors) {
    try {
      const els = doc.querySelectorAll<HTMLElement>(sel);
      for (const el of els) {
        // Guard: NEVER treat assistant model-response output as a quota banner
        if (el.closest("model-response, message-content, [data-blindbox-responses]")) {
          continue;
        }
        if (!seen.has(el)) {
          seen.add(el);
          results.push(el);
        }
      }
    } catch {
      // ignore invalid selector
    }
  }
  return results;
}

export function detectActiveModel(
  doc: Document,
  cfg: ExternalSelectorConfig = DEFAULT_EXTERNAL_SELECTORS
): string | null {
  const selectors =
    cfg.modelPickerSelectors ?? DEFAULT_EXTERNAL_SELECTORS.modelPickerSelectors ?? [];
  const el = findModelPickerElement(doc, selectors);
  if (!el) return null;
  const txt = extractCleanButtonText(el);
  if (!txt) return null;
  if (isAutoModelLabel(txt)) return "Auto";
  return txt.slice(0, 64);
}

export function detectQuotaFromDocument(
  doc: Document,
  cfg: ExternalSelectorConfig = DEFAULT_EXTERNAL_SELECTORS
): QuotaInfo {
  const planTier = detectPlanTier(doc, cfg);
  const activeModel = detectActiveModel(doc, cfg);
  const bannerSelectors = [
    ...(cfg.quotaBannerSelectors ?? DEFAULT_EXTERNAL_SELECTORS.quotaBannerSelectors ?? []),
    ...(cfg.alertBannerSelectors ?? DEFAULT_EXTERNAL_SELECTORS.alertBannerSelectors ?? []),
    ...(cfg.rateLimitSelectors ?? DEFAULT_EXTERNAL_SELECTORS.rateLimitSelectors ?? []),
  ];

  const banners = queryMatchingElements(doc, bannerSelectors);
  for (const el of banners) {
    const txt = el.textContent ?? "";
    const parsed = parseQuotaFromText(txt, planTier);
    if (parsed) {
      parsed.active_model = activeModel;
      return parsed;
    }
  }

  return {
    status: "OK",
    remaining_percent: null,
    remaining_requests: null,
    limit_requests: null,
    used_in_window: 0,
    reset_at: null,
    plan_tier: planTier,
    active_model: activeModel,
    source: "dom_clean",
    raw_label: null,
    updated_at: new Date().toISOString(),
  };
}
