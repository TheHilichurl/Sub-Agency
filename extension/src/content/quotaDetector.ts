import { DiscoveredModel, ExternalSelectorConfig, QuotaInfo, QuotaStatus } from "../shared/protocol";
import { detectProviderFromUrl } from "../shared/provider";
import {
  DEFAULT_EXTERNAL_SELECTORS,
  extractCleanButtonText,
  findModelPickerElement,
  isAutoModelLabel,
  scrapePassiveModelsFromDom,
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

function extractSectionUsedPercent(section: string): number | null {
  if (!section) return null;
  const m = section.match(
    /(?:(\d{1,3}(?:\.\d+)?)\s*%\s*(?:used|đã dùng|đã sử dụng)|(?:đã dùng|đã sử dụng)\s*(\d{1,3}(?:\.\d+)?)\s*%)/i
  );
  if (!m) return null;
  const v = Number(m[1] ?? m[2]);
  return Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null;
}

function extractSectionResetTime(section: string): string | null {
  if (!section) return null;
  // Match line-by-line first so Vietnamese dates ("22 thg 12 lúc 21:39") and EN ("Dec 24 at 2:35 AM") stay crisp with zero bleed!
  const lines = section.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const m = line.match(
      /(?:resets?\s+(?:at|in|on)\s+|resets?\s+|đặt lại\s+(?:vào|lúc|sau)\s+|đặt lại\s+)(.+)$/i
    );
    if (m && m[1]) {
      const cleaned = m[1]
        .replace(/\s*(?:\d{1,3}(?:\.\d+)?\s*%\s*(?:used|đã dùng|đã sử dụng)|(?:đã dùng|đã sử dụng)\s*\d{1,3}(?:\.\d+)?\s*%).*$/i, "")
        .trim();
      if (cleaned.length >= 2) return cleaned.slice(0, 48);
    }
  }
  return null;
}

export function parseUsagePageText(
  rawText: string,
  tierHint: string | null = null
): QuotaInfo | null {
  if (!rawText || rawText.trim().length < 10) return null;
  const normalized = rawText.replace(/\r/g, "");
  const flat = normalized.replace(/\s+/g, " ").trim();
  const hasUsageHeader =
    /usage\s+limits|current\s+usage|weekly\s+limit|giới hạn sử dụng|hạn mức sử dụng|mức sử dụng hiện tại|(?:giới hạn|hạn mức)\s+(?:hằng|hàng)\s+tuần/i.test(
      flat
    );
  if (!hasUsageHeader) return null;

  // Detect explicit plan badge right next to "Usage limits" / "Giới hạn sử dụng" / "Hạn mức sử dụng"
  let detectedTier = tierHint;
  const headerBadge = flat.match(
    /(?:usage\s+limits|giới hạn sử dụng|hạn mức sử dụng)\s+(ultra|pro|advanced|free)\b/i
  );
  if (headerBadge && headerBadge[1]) {
    const b = headerBadge[1].toLowerCase();
    if (b === "ultra") detectedTier = "Gemini Ultra";
    else if (b === "pro") detectedTier = "Gemini Pro";
    else if (b === "advanced") detectedTier = "Gemini Advanced";
    else if (b === "free") detectedTier = "Gemini Free";
  }

  // Slice into independent 5h Current section & Weekly Limit section preserving newlines
  const curIdx = normalized.search(/(?:current\s+usage|mức sử dụng hiện tại)/i);
  const wkIdx = normalized.search(/(?:weekly\s+limit|(?:giới hạn|hạn mức)\s+(?:hằng|hàng)\s+tuần)/i);
  const endTailRe = /(?:get\s+5x|upgrade|nâng cấp|usage\s+settings|cài đặt mức sử dụng|extra\s+usage)/i;

  let currentSection = "";
  if (curIdx >= 0) {
    const endPos = wkIdx > curIdx ? wkIdx : Math.min(normalized.length, curIdx + 280);
    currentSection = normalized.slice(curIdx, endPos);
  }
  let weeklySection = "";
  if (wkIdx >= 0) {
    const tailSlice = normalized.slice(wkIdx);
    const tailEndRel = tailSlice.search(endTailRe);
    weeklySection =
      tailEndRel > 0 ? tailSlice.slice(0, tailEndRel) : tailSlice.slice(0, 280);
  }

  const curUsed = extractSectionUsedPercent(currentSection);
  const wkUsed = extractSectionUsedPercent(weeklySection);
  if (curUsed === null && wkUsed === null) {
    return null;
  }

  // Google displays "% used" -> Remaining quota is strictly (100 - used)%!
  const curRemaining = curUsed !== null ? Math.round((100 - curUsed) * 10) / 10 : null;
  const wkRemaining = wkUsed !== null ? Math.round((100 - wkUsed) * 10) / 10 : null;
  const minRemaining =
    curRemaining !== null && wkRemaining !== null
      ? Math.min(curRemaining, wkRemaining)
      : (curRemaining ?? wkRemaining ?? 100);

  const curResetAt = extractSectionResetTime(currentSection);
  const wkResetAt = extractSectionResetTime(weeklySection);

  const labelParts: string[] = [];
  if (detectedTier) labelParts.push(detectedTier.replace(/^Gemini\s+/i, ""));
  if (curUsed !== null && curRemaining !== null) {
    labelParts.push(`5h: ${curRemaining}% left (${curUsed}% used)`);
  }
  if (wkUsed !== null && wkRemaining !== null) {
    labelParts.push(`Wk: ${wkRemaining}% left (${wkUsed}% used)`);
  }
  if (curResetAt) labelParts.push(`Resets ${curResetAt}`);

  return {
    status: deriveStatus(minRemaining, null, minRemaining <= 0),
    remaining_percent: curRemaining ?? wkRemaining,
    weekly_remaining_percent: wkRemaining,
    remaining_requests: null,
    limit_requests: null,
    used_in_window: 0,
    reset_at: curResetAt,
    weekly_reset_at: wkResetAt,
    plan_tier: detectedTier,
    active_model: null,
    source: "gemini_usage_page",
    raw_label: labelParts.join(" • ").slice(0, 160),
    updated_at: new Date().toISOString(),
  };
}

export function parseQuotaFromText(
  rawText: string,
  tierHint: string | null = null
): QuotaInfo | null {
  const usagePage = parseUsagePageText(rawText, tierHint);
  if (usagePage) return usagePage;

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

  // Percentage remaining pattern: e.g. "85% remaining", "20% còn lại"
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

  // Percentage used pattern: e.g. "5% used", "0% used", "Đã dùng 15%"
  const usedPctMatch = cleaned.match(
    /(?:(\d{1,3}(?:\.\d+)?)\s*%\s*(?:used|đã dùng|đã sử dụng)|(?:đã dùng|đã sử dụng)\s*(\d{1,3}(?:\.\d+)?)\s*%)/i
  );
  if (usedPctMatch) {
    const used = Math.max(0, Math.min(100, Number(usedPctMatch[1] ?? usedPctMatch[2])));
    const remainingPct = Math.round((100 - used) * 10) / 10;
    return {
      status: deriveStatus(remainingPct, null, remainingPct <= 0),
      remaining_percent: remainingPct,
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
  // Check Usage limits page title badge FIRST ("Usage limits PRO" / "Usage limits ULTRA")
  const mainText = (doc.body?.innerText || doc.body?.textContent || "").replace(/\s+/g, " ").trim();
  const usageBadge = mainText.match(
    /(?:usage\s+limits|giới hạn sử dụng|hạn mức sử dụng)\s+(ultra|pro|advanced|free)\b/i
  );
  if (usageBadge && usageBadge[1]) {
    const b = usageBadge[1].toLowerCase();
    if (b === "ultra") return "Gemini Ultra";
    if (b === "pro") return "Gemini Pro";
    if (b === "advanced") return "Gemini Advanced";
    if (b === "free") return "Gemini Free";
  }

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
  let sawExplicitFree = false;
  for (const sel of selectors) {
    try {
      const els = doc.querySelectorAll<HTMLElement>(sel);
      for (const el of els) {
        if (el.closest("model-response, message-content, [data-blindbox-responses]")) continue;
        const txt = ((el.textContent ?? "") + " " + (el.getAttribute("aria-label") ?? ""))
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        if (!txt || txt.length > 260) continue;
        // Never treat upsell promo cards ("Get 5x more usage with AI Ultra · Upgrade") as user's own tier or Free!
        const isUpsellPromo =
          txt.includes("get 5x") ||
          txt.includes("upgrade to ai ultra") ||
          txt.includes("upgrade to ultra") ||
          txt.includes("with ai ultra") ||
          txt.includes("/month");
        if (isUpsellPromo) continue;

        if (/\bultra\b/.test(txt) && !txt.includes("upgrade") && !txt.includes("nâng cấp")) {
          return "Gemini Ultra";
        }
        if (/\badvanced\b/.test(txt) && !txt.includes("upgrade") && !txt.includes("nâng cấp")) {
          return "Gemini Advanced";
        }
        if (/\bpro\b/.test(txt) && !txt.includes("upgrade to pro") && !txt.includes("upgrade to google ai pro") && !txt.includes("nâng cấp lên")) {
          return "Gemini Pro";
        }
        if (
          txt.includes("upgrade to google ai pro") ||
          txt.includes("upgrade to pro") ||
          txt.includes("nâng cấp lên pro") ||
          /\b(?:free plan|gói miễn phí)\b/.test(txt)
        ) {
          sawExplicitFree = true;
        }
      }
    } catch {
      // ignore invalid selector
    }
  }
  return sawExplicitFree ? "Gemini Free" : null;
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
  const provider = detectProviderFromUrl(doc.location?.href);
  let passiveModels: DiscoveredModel[] = [];
  try {
    passiveModels = scrapePassiveModelsFromDom(doc, cfg);
  } catch {
    passiveModels = [];
  }

  // Authoritative real usage page: https://gemini.google.com/usage
  const pathStr = doc.location?.pathname ?? "";
  const bodyText = doc.body?.innerText || doc.body?.textContent || "";
  if (
    pathStr.includes("/usage") ||
    /usage\s+limits|current\s+usage|mức sử dụng hiện tại/i.test(bodyText)
  ) {
    const usageParsed = parseUsagePageText(bodyText, planTier);
    if (usageParsed) {
      usageParsed.active_model = activeModel;
      usageParsed.provider = provider;
      if (passiveModels.length > 0) usageParsed.available_models = passiveModels;
      return usageParsed;
    }
  }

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
      parsed.provider = provider;
      if (passiveModels.length > 0) parsed.available_models = passiveModels;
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
    provider,
    available_models: passiveModels.length > 0 ? passiveModels : null,
    source: "dom_clean",
    raw_label: null,
    updated_at: new Date().toISOString(),
  };
}
