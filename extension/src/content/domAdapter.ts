import {
  AlertReason,
  DiscoveredModel,
  DomHealthReport,
  ExternalSelectorConfig,
} from "../shared/protocol";
import {
  buildCanonicalModelSlug,
  buildDefaultDiscoveredModel,
  canonicalAliasesForTier,
  canonicalEffortLabel,
  defaultEffortsForModel,
  detectProviderFromUrl,
  EffortLevel,
  parseModelEffort,
  ProviderId,
  resolveSemanticTier,
  SemanticModelTier,
  stripEffortSuffix,
} from "../shared/provider";

export interface DomSelectorProfile {
  inputSelector: string;
  submitSelector: string;
  fileInputSelector: string;
  dropZoneSelector: string;
  streamingIndicatorSelector: string;
  responseContainerSelector: string;
  responseItemSelector: string;
  newChatButtonSelector: string;
  captchaSelector: string;
  sessionExpiredSelector: string;
  rateLimitSelector: string;
  alertBannerSelector: string;
  modelPickerSelector: string;
  modelOptionSelector: string;
}

export const DEFAULT_EXTERNAL_SELECTORS: ExternalSelectorConfig = {
  inputSelectors: [
    'rich-textarea div.ql-editor[contenteditable="true"]',
    'div.ql-editor[role="textbox"]',
    "rich-textarea textarea",
    'div.ProseMirror[contenteditable="true"][data-testid="chat-input"]',
    'div.ProseMirror[contenteditable="true"]',
    'textarea[placeholder*="DeepSeek" i]',
    "#chat-input",
    'div[contenteditable="true"][role="textbox"]',
    "textarea[data-blindbox-input]",
    "textarea",
  ],
  submitSelectors: [
    "button.send-button:not(.stop)",
    'button[aria-label="Send message" i]',
    'button[aria-label="Gửi tin nhắn" i]',
    'button[aria-label*="Send" i]',
    'button[aria-label*="Gửi" i]',
    'button[aria-label*="Submit" i]',
    'button[aria-label*="Ask" i]',
    'button[mattooltip*="Send" i]',
    'button[mattooltip*="Gửi" i]',
    'button:has(mat-icon[fonticon="send"])',
    'button:has(mat-icon[data-mat-icon-name="send"])',
    'button:has(mat-icon[fonticon="arrow_upward"])',
    'button:has(mat-icon[data-mat-icon-name="arrow_upward"])',
    ".send-button-container button",
    "button[data-blindbox-submit]",
    '[data-testid="send-button"]',
    '[role="button"][aria-label*="Send" i]',
    '[role="button"][aria-label*="Gửi" i]',
    'button[type="submit"]',
  ],
  streamingSelectors: [
    "button.send-button.stop",
    'button[aria-label*="Stop response" i]',
    'button[aria-label*="Stop generating" i]',
    'button[aria-label*="Stop" i]',
    'button[aria-label*="Dừng phản hồi" i]',
    'button[aria-label*="Ngừng tạo" i]',
    '[role="button"][aria-label*="Stop" i]',
    '[data-testid="stop-button"]',
    'mat-icon[fonticon="stop"]',
    '[data-blindbox-streaming="true"]',
  ],
  responseContainerSelectors: [
    "infinite-scroller.chat-history",
    "chat-window",
    "[data-blindbox-responses]",
    "main",
  ],
  responseItemSelectors: [
    "model-response message-content",
    "model-response .model-response-text",
    "message-content .markdown",
    '[data-testid="assistant-message"]',
    ".font-claude-response",
    ".font-claude-message",
    ".ds-markdown",
    '[data-blindbox-message="assistant"]',
    '[data-message-author-role="assistant"]',
    ".assistant-message",
  ],
  fileInputSelectors: ['input[type="file"]'],
  dropZoneSelectors: [
    "rich-textarea",
    ".input-area-container",
    "[data-blindbox-dropzone]",
    "form",
    "main",
  ],
  newChatSelectors: [
    'button[aria-label*="New chat"]',
    'button[aria-label*="Cuộc trò chuyện mới"]',
    '[data-test-id="new-chat-button"]',
    'a[href="/app"]',
    "button[data-blindbox-new-chat]",
    'a[data-testid="create-new-chat-button"]',
  ],
  captchaSelectors: [
    '[data-blindbox-alert="NEEDS_HUMAN"]',
    'iframe[src*="challenges.cloudflare.com"]',
    'iframe[src*="recaptcha"]',
    ".cf-turnstile",
  ],
  sessionExpiredSelectors: [
    '[data-blindbox-alert="SESSION_EXPIRED"]',
    '[data-testid="login-button"]',
    'a[href*="accounts.google.com/ServiceLogin"]',
  ],
  rateLimitSelectors: ['[data-blindbox-alert="RATE_LIMITED"]'],
  alertBannerSelectors: [
    '[role="alert"]',
    '[role="dialog"]',
    ".cdk-overlay-container",
    "[data-blindbox-alert]",
  ],
  quotaBannerSelectors: [
    '[role="alert"]',
    '[role="status"]',
    '[role="dialog"]',
    ".cdk-overlay-container",
    ".mat-mdc-snack-bar-container",
    ".usage-limit-banner",
    "[data-blindbox-quota]",
    "bard-sidenav-container .banner",
    "upsell-banner",
  ],
  tierBadgeSelectors: [
    "[data-blindbox-tier]",
    'header button[aria-label*="Gemini"]',
    "bard-mode-switcher",
    ".pill-ui-logo-container",
    'a[href*="one.google.com"]',
    'button[aria-label*="Upgrade"]',
    'button[aria-label*="Nâng cấp"]',
  ],
  modelPickerSelectors: [
    'button[data-test-id="bard-mode-menu-button"]',
    "bard-mode-switcher button",
    'button[data-testid="model-selector-dropdown"]',
    'button[data-testid*="model" i]',
    'button[aria-haspopup="menu"][aria-label*="model" i]',
    "[data-blindbox-model-picker]",
  ],
  modelOptionSelectors: [
    '[role="menuitem"]',
    '[role="menuitemradio"]',
    '[role="option"]',
    ".mat-mdc-menu-item",
    "[data-blindbox-model-option]",
  ],
};

export function compileSelectorProfile(cfg: ExternalSelectorConfig): DomSelectorProfile {
  return {
    inputSelector: cfg.inputSelectors.join(", "),
    submitSelector: cfg.submitSelectors.join(", "),
    fileInputSelector: cfg.fileInputSelectors.join(", "),
    dropZoneSelector: cfg.dropZoneSelectors.join(", "),
    streamingIndicatorSelector: cfg.streamingSelectors.join(", "),
    responseContainerSelector: cfg.responseContainerSelectors.join(", "),
    responseItemSelector: cfg.responseItemSelectors.join(", "),
    newChatButtonSelector: cfg.newChatSelectors.join(", "),
    captchaSelector: cfg.captchaSelectors.join(", "),
    sessionExpiredSelector: cfg.sessionExpiredSelectors.join(", "),
    rateLimitSelector: cfg.rateLimitSelectors.join(", "),
    alertBannerSelector: cfg.alertBannerSelectors.join(", "),
    modelPickerSelector: (cfg.modelPickerSelectors ?? DEFAULT_EXTERNAL_SELECTORS.modelPickerSelectors ?? []).join(", "),
    modelOptionSelector: (cfg.modelOptionSelectors ?? DEFAULT_EXTERNAL_SELECTORS.modelOptionSelectors ?? []).join(", "),
  };
}

export const DEFAULT_SELECTOR_PROFILE: DomSelectorProfile =
  compileSelectorProfile(DEFAULT_EXTERNAL_SELECTORS);

export interface AlertCondition {
  reason: AlertReason;
  detail: string;
}

export interface ModelSelectResult {
  ok: boolean;
  active_model: string | null;
  verified_effort: string | null;
  picker_found: boolean;
  base_matched: boolean;
  effort_matched: boolean;
  downgraded_to_auto?: boolean;
  fallback_reason?: string | null;
  discovered_models?: DiscoveredModel[];
  diag: string;
}

export function isAutoModelLabel(raw: string | null | undefined): boolean {
  const c = (raw ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!c) return false;
  return (
    c === "auto" ||
    c === "gemini auto" ||
    c === "tự động" ||
    c.startsWith("auto ") ||
    c.startsWith("tự động ") ||
    (c.includes("auto") &&
      !c.includes("hydrogen") &&
      !c.includes("helium") &&
      !c.includes("neon") &&
      !c.includes("carbon"))
  );
}

function isModelOptionLockedOrExhausted(el: HTMLElement, text: string): boolean {
  const disabledAttr =
    Boolean((el as HTMLButtonElement).disabled) ||
    el.getAttribute("aria-disabled") === "true" ||
    el.classList.contains("mat-mdc-menu-item-disabled") ||
    el.classList.contains("disabled");
  if (disabledAttr) return true;
  const lower = text.toLowerCase();
  return (
    lower.includes("upgrade") ||
    lower.includes("nâng cấp") ||
    lower.includes("limit reached") ||
    lower.includes("đạt giới hạn") ||
    lower.includes("hết hạn mức") ||
    lower.includes("quota exceeded") ||
    lower.includes("unavailable") ||
    lower.includes("không khả dụng")
  );
}

const MATERIAL_LIGATURE_RE =
  /\b(keyboard_arrow_down|keyboard_arrow_up|expand_more|expand_less|arrow_drop_down|arrow_drop_up|chevron_right|check|done)\b/gi;

const SUBTITLE_PHRASE_RE =
  /^(adapts to your needs|everyday help|deeper analysis|code\s*&\s*complex|trợ giúp hằng ngày|hỗ trợ hằng ngày|trợ giúp hàng ngày|phân tích chuyên sâu|phân tích sâu|tự động thích ứng|extra thorough|balanced depth|fast and efficient)/i;
const THINKING_MENU_RE =
  /thinking level|mức độ tư duy|mức độ suy nghĩ|mức độ suy luận|mức độ lập luận|cấp độ tư duy|cấp độ suy luận|mức độ|cấp độ/i;
const BADGE_ONLY_RE = /^(new|mới|beta|preview|upgrade|nâng cấp)$/i;

function extractElementTextLines(el: HTMLElement): string[] {
  const lines: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      const cleaned = (node.textContent ?? "")
        .replace(MATERIAL_LIGATURE_RE, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (cleaned && !BADGE_ONLY_RE.test(cleaned)) {
        lines.push(cleaned);
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const elem = node as HTMLElement;
    const tag = elem.tagName?.toUpperCase() ?? "";
    if (tag === "MAT-ICON" || tag === "SVG" || elem.getAttribute("aria-hidden") === "true") {
      return;
    }
    for (const child of Array.from(elem.childNodes)) {
      walk(child);
    }
  };
  walk(el);
  const deduped: string[] = [];
  for (const line of lines) {
    if (deduped.length === 0 || deduped[deduped.length - 1] !== line) {
      deduped.push(line);
    }
  }
  if (deduped.length === 1) {
    const single = deduped[0];
    const subM = single.match(
      /(adapts to your needs|everyday help|deeper analysis|code\s*&\s*complex|trợ giúp hằng ngày|hỗ trợ hằng ngày|trợ giúp hàng ngày|phân tích chuyên sâu|phân tích sâu|tự động thích ứng)/i
    );
    if (subM && subM[1] && single.length > subM[1].length + 1) {
      const sub = subM[1].trim();
      const rest = single.replace(subM[1], "").replace(/\s+/g, " ").trim();
      if (rest) return [rest, sub];
    }
  }
  return deduped;
}

function isElementSelectedOption(el: HTMLElement): boolean {
  if (
    el.getAttribute("aria-checked") === "true" ||
    el.getAttribute("aria-selected") === "true" ||
    el.getAttribute("aria-current") === "true" ||
    el.classList.contains("selected")
  ) {
    return true;
  }
  const icons = el.querySelectorAll<HTMLElement>("mat-icon");
  for (const ic of Array.from(icons)) {
    if (ic.style?.display === "none" || ic.style?.visibility === "hidden" || ic.style?.opacity === "0") {
      continue;
    }
    const txt = (ic.textContent ?? "").trim().toLowerCase();
    const attr = (ic.getAttribute("fonticon") ?? ic.getAttribute("data-mat-icon-name") ?? "").toLowerCase();
    if (txt === "check" || txt === "check_circle" || txt === "done" || attr === "check" || attr === "check_circle" || attr === "done") {
      return true;
    }
  }
  return false;
}

const CLAUDE_NOISE_RE =
  /(\(opens in new tab\)|opens in new tab|\bmore models\b|\bextended thinking\b|\bthinking budget\b|\blearn more\b|\bmanage plan\b|\bupgrade to\b|\bincluded in max\b|\bfor complex work\b|\bavailable on\b|\bsee plans\b|\bselect effort\b|\bchoose effort\b|\bfor your toughest challenges\b|\bpro,\s*max,\s*or ultra\b|^effort\b)/i;

function isClaudeJunkEntry(text: string): boolean {
  const clean = text.trim();
  if (!clean) return true;
  if (CLAUDE_NOISE_RE.test(clean)) return true;
  const low = clean.toLowerCase();
  if (low === "effort" || low === "medium" || low === "low" || low === "high" || low === "max") {
    return true;
  }
  return false;
}

function extractCanonicalClaudeModelName(raw: string): {
  title: string;
  tier: SemanticModelTier;
  slug: string;
} | null {
  const clean = raw.replace(/\(opens in new tab\)/gi, " ").replace(/\s+/g, " ").trim();
  const m = clean.match(/\b(?:claude\s*)?(opus|sonnet|haiku|fable)\s*(\d+(?:\.\d+)?)?\b/i);
  if (!m) return null;
  const familyRaw = m[1].toLowerCase();
  const familyTitle = familyRaw.charAt(0).toUpperCase() + familyRaw.slice(1);
  const ver = m[2] ? ` ${m[2]}` : "";
  const title = `${familyTitle}${ver}`;
  const slugVer = m[2] ? `-${m[2].replace(/\./g, "-")}` : "";
  const slug = `claude:${familyRaw}${slugVer}`;
  const tier: SemanticModelTier =
    familyRaw === "haiku" ? "fast" : familyRaw === "opus" || familyRaw === "fable" ? "ultra" : "pro";
  return { title, tier, slug };
}

export function extractCatalogFromMenuItems(
  options: HTMLElement[],
  provider: ProviderId = "gemini"
): { models: DiscoveredModel[]; hasThinkingSubmenu: boolean } {
  let hasThinkingSubmenu = false;
  const parsedRaw: Array<{
    el: HTMLElement;
    title: string;
    subtitle: string | null;
    rawCombined: string;
    tier: SemanticModelTier;
    locked: boolean;
    selected: boolean;
    explicitSlug?: string;
  }> = [];

  for (const opt of options) {
    const rawCombined = extractCleanButtonText(opt);
    if (!rawCombined) continue;
    const low = rawCombined.toLowerCase();
    // Strict Claude sanitizer: reject promo/upsell links, submenu headers ("More models", "Effort"),
    // and "(opens in new tab)" accessibility garbage BEFORE parsing model names!
    if (provider === "claude") {
      if (opt.tagName?.toUpperCase() === "A" || opt.closest('a[target="_blank"]')) {
        continue;
      }
      if (isClaudeJunkEntry(rawCombined) && !/\b(sonnet|opus|haiku|fable)\s*\d/i.test(rawCombined)) {
        if (/effort|extended thinking/i.test(low)) {
          hasThinkingSubmenu = true;
        }
        continue;
      }
      const claudeMatch = extractCanonicalClaudeModelName(rawCombined);
      if (!claudeMatch) {
        continue;
      }
      if (/\bfor complex work\b|\bincluded in max\b|\(opens in new tab\)/i.test(rawCombined) && !opt.hasAttribute("aria-checked") && !opt.hasAttribute("aria-selected")) {
        // Still allow locked indicator for real upgrade-gated models like Fable 5.2,
        // but skip pure promo banners wrapping another model name.
        if (rawCombined.length > 90) continue;
      }
      const locked =
        isModelOptionLockedOrExhausted(opt, rawCombined) ||
        /\b(upgrade|max and ultra|pro,\s*max,\s*or ultra)\b/i.test(rawCombined);
      const subtitle =
        claudeMatch.tier === "fast"
          ? "Fastest for quick answers"
          : claudeMatch.tier === "ultra"
            ? locked
              ? "Upgrade required · Max/Ultra"
              : "Deep architecture & analysis"
            : "Balanced coding & reasoning";
      parsedRaw.push({
        el: opt,
        title: claudeMatch.title,
        subtitle,
        rawCombined,
        tier: claudeMatch.tier,
        locked,
        selected: isElementSelectedOption(opt),
        explicitSlug: claudeMatch.slug,
      });
      continue;
    }
    const hasSubmenuAttr = opt.getAttribute("aria-haspopup") === "menu";
    const isThinking =
      THINKING_MENU_RE.test(low) &&
      !low.includes("hydrogen") &&
      !low.includes("helium") &&
      !low.includes("neon") &&
      !low.includes("carbon");
    if (isThinking || (hasSubmenuAttr && /thinking|tư duy|suy luận/i.test(low))) {
      hasThinkingSubmenu = true;
      continue;
    }
    if (
      /^(low|medium|high|thấp|trung bình|cao)\b/i.test(low) &&
      /(fast and efficient|balanced depth|extra thorough|nhanh và hiệu quả|cân bằng|kỹ lưỡng)/i.test(low)
    ) {
      hasThinkingSubmenu = true;
      continue;
    }
    if (
      /(tải tệp|thêm từ drive|add from drive|upload file|google drive|nhập mã|import code|google photos|thinking level|mức độ)/i.test(
        low
      ) ||
      /^(?:nâng cấp|để sau|hủy|đóng|tìm hiểu thêm|upgrade|not now|maybe later|dismiss|cancel|close|learn more|no thanks|got it)$/i.test(
        low
      )
    ) {
      continue;
    }

    const lines = extractElementTextLines(opt);
    let title = rawCombined;
    let subtitle: string | null = null;
    if (lines.length >= 2) {
      if (SUBTITLE_PHRASE_RE.test(lines[0]) && !SUBTITLE_PHRASE_RE.test(lines[1])) {
        subtitle = lines[0];
        title = lines[1];
      } else if (SUBTITLE_PHRASE_RE.test(lines[1])) {
        title = lines[0];
        subtitle = lines[1];
      } else {
        const w0 = lines[0].split(/\s+/).length;
        const w1 = lines[1].split(/\s+/).length;
        if ((w1 === 1 && w0 >= 2) || (w0 > w1 + 1 && w1 <= 3)) {
          subtitle = lines[0];
          title = lines.slice(1).join(" ").trim();
        } else {
          title = lines[0];
          subtitle = lines.slice(1).join(" · ").trim();
        }
      }
    }
    // Strip trailing effort suffix while keeping clean model label (e.g. "Helium", "Neon", "4 Neon")
    const cleanDisplay = stripEffortSuffix(title).trim() || title;
    const tier = resolveSemanticTier(`${cleanDisplay} ${subtitle ?? ""}`);
    parsedRaw.push({
      el: opt,
      title: cleanDisplay,
      subtitle,
      rawCombined,
      tier,
      locked: isModelOptionLockedOrExhausted(opt, rawCombined),
      selected: isElementSelectedOption(opt),
    });
  }

  // Positional fallback tier assignment for Gemini menus if a tier was renamed to an unrecognized word/subtitle!
  let nonAutoIdx = 0;
  const standardGeminiLook =
    provider === "gemini" &&
    parsedRaw.some((p) => p.tier === "auto" || p.tier === "pro" || p.tier === "fast" || hasThinkingSubmenu);
  const models: DiscoveredModel[] = [];
  const seenIds = new Set<string>();

  for (const item of parsedRaw) {
    let tier = item.tier;
    if (tier !== "auto") {
      if (tier === "custom" && standardGeminiLook) {
        if (nonAutoIdx === 0) tier = "fast";
        else if (nonAutoIdx === 1) tier = "pro";
        else if (nonAutoIdx === 2) tier = "ultra";
      }
      nonAutoIdx++;
    }
    const id = item.explicitSlug ?? buildCanonicalModelSlug(provider, item.title, tier);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const defaultEfforts = defaultEffortsForModel(provider, tier, item.title);
    const supportsEffort =
      provider === "gemini"
        ? tier !== "auto" && tier !== "ultra" && (hasThinkingSubmenu || tier === "fast" || tier === "pro")
        : defaultEfforts.length > 0;
    models.push({
      id,
      provider,
      name: item.title,
      display_name: item.title,
      subtitle: item.subtitle,
      tier,
      supports_effort: supportsEffort,
      efforts: supportsEffort ? defaultEfforts : [],
      aliases: canonicalAliasesForTier(tier),
      locked: item.locked,
      selected: item.selected,
    });
  }

  return { models, hasThinkingSubmenu };
}

export function extractEffortLabelsFromMenuItems(items: HTMLElement[]): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const el of items) {
    const raw = extractCleanButtonText(el);
    if (!raw) continue;
    const low = raw.toLowerCase();
    if (
      low.includes("thinking level") ||
      low.includes("mức độ") ||
      low.includes("cấp độ") ||
      low.includes("hydrogen") ||
      low.includes("helium") ||
      low.includes("neon") ||
      low.includes("carbon") ||
      low.includes("claude") ||
      low.includes("deepseek") ||
      /\bauto\b/i.test(low)
    ) {
      continue;
    }
    const firstLine = extractElementTextLines(el)[0] ?? raw;
    const parsed = parseModelEffort(firstLine) ?? parseModelEffort(raw);
    const canon = canonicalEffortLabel(parsed);
    if (canon && !seen.has(canon)) {
      seen.add(canon);
      labels.push(canon);
    }
  }
  return labels;
}

export function scrapePassiveModelsFromDom(
  doc: Document,
  cfg: ExternalSelectorConfig = DEFAULT_EXTERNAL_SELECTORS
): DiscoveredModel[] {
  const provider = detectProviderFromUrl(doc.location?.href);
  const menuSelectors = [
    ...(cfg.modelOptionSelectors ?? DEFAULT_EXTERNAL_SELECTORS.modelOptionSelectors ?? []),
    '.cdk-overlay-container [role="menuitem"]',
    '.cdk-overlay-container [role="menuitemradio"]',
    '.cdk-overlay-container button',
  ]
    .filter((s) => s.trim().length > 0)
    .join(", ");

  const overlayEls = menuSelectors
    ? Array.from(doc.querySelectorAll<HTMLElement>(menuSelectors))
    : [];
  if (overlayEls.length > 0) {
    const { models } = extractCatalogFromMenuItems(overlayEls, provider);
    if (models.length > 0) return models;
  }

  // Fallback when menu is closed: extract live model name cleanly from the active picker button!
  const pickerSelectors =
    cfg.modelPickerSelectors ?? DEFAULT_EXTERNAL_SELECTORS.modelPickerSelectors ?? [];
  const picker = findModelPickerElement(doc, pickerSelectors);
  if (picker) {
    const btnText = extractCleanButtonText(picker);
    if (btnText) {
      const m = buildDefaultDiscoveredModel(provider, btnText, { selected: true });
      return [m];
    }
  }
  return [];
}

export function extractCleanButtonText(el: HTMLElement): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      parts.push(node.textContent ?? "");
      return;
    }
    if (node.nodeType !== 1) return;
    const elem = node as HTMLElement;
    const tag = elem.tagName?.toUpperCase() ?? "";
    if (
      tag === "MAT-ICON" ||
      tag === "SVG" ||
      elem.getAttribute("aria-hidden") === "true"
    ) {
      return;
    }
    for (const child of Array.from(elem.childNodes)) {
      walk(child);
    }
  };
  walk(el);

  let raw = parts.join(" ").replace(MATERIAL_LIGATURE_RE, " ").replace(/\s+/g, " ").trim();
  if (!raw) {
    raw = (el.getAttribute("aria-label") ?? "")
      .replace(MATERIAL_LIGATURE_RE, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  return raw;
}

export function findModelPickerElement(
  doc: Document,
  selectors: string[]
): HTMLElement | null {
  const isDisabledEl = (el: HTMLElement): boolean =>
    Boolean((el as HTMLButtonElement).disabled) ||
    el.getAttribute("aria-disabled") === "true";

  const pickBestMatch = (matches: HTMLElement[]): HTMLElement | null => {
    if (matches.length === 0) return null;
    if (matches.length === 1) return matches[0];
    const hasVisibleBox = matches.some((el) => {
      try {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      } catch {
        return false;
      }
    });
    if (hasVisibleBox) {
      const visEnabled = matches.find((el) => {
        if (isDisabledEl(el)) return false;
        try {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        } catch {
          return false;
        }
      });
      if (visEnabled) return visEnabled;
      const vis = matches.find((el) => {
        try {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        } catch {
          return false;
        }
      });
      if (vis) return vis;
    }
    return matches.find((el) => !isDisabledEl(el)) ?? matches[0];
  };

  for (const rawSel of selectors) {
    const sel = rawSel.trim();
    if (!sel) continue;
    try {
      const hits = Array.from(doc.querySelectorAll<HTMLElement>(sel));
      const best = pickBestMatch(hits);
      if (best) return best;
    } catch {
      // ignore invalid selector
    }
  }

  // Fallback: scan visible Gemini / Claude / DeepSeek mode/model pill buttons near composer or header
  const candidates = doc.querySelectorAll<HTMLElement>(
    'button[aria-haspopup="menu"], bard-mode-switcher button, .input-area-container button, header button, fieldset button, form button'
  );
  for (const btn of candidates) {
    const txt = extractCleanButtonText(btn);
    if (
      txt.length > 0 &&
      txt.length <= 64 &&
      !/^gemini$/i.test(txt) &&
      /^(auto|tự động|everyday help|trợ giúp|hỗ trợ|deeper analysis|phân tích|code\s*&\s*complex|4?\s*helium|4?\s*hydrogen|4?\s*neon|4?\s*carbon|helium|hydrogen|neon|carbon|fast|nhanh|pro|thinking|suy luận|2\.5|claude|sonnet|opus|haiku|deepseek)/i.test(
        txt
      )
    ) {
      return btn;
    }
  }
  return null;
}

export interface WorkerDomAdapter {
  getInputElement(): HTMLElement | null;
  getSubmitButton(): HTMLButtonElement | null;
  getFileInput(): HTMLInputElement | null;
  getDropZone(): HTMLElement | null;
  getResponseContainer(): HTMLElement;
  isStreaming(): boolean;
  getLatestResponseText(expectedNonce?: string): string;
  clickNewChat(): boolean;
  detectAlertCondition(): AlertCondition | null;
  checkDomHealth(): DomHealthReport;
  getActiveModelName(): string | null;
  selectModel(targetModel: string): Promise<boolean>;
  selectModelDetailed?(targetModel: string): Promise<ModelSelectResult>;
  discoverAvailableModels?(openMenuIfClosed?: boolean): Promise<DiscoveredModel[]>;
  selectSessionMode?(mode: "chat" | "task"): Promise<boolean>;
  tryAutoApproveTaskPrompt?(): boolean;
  tryDismissOnboardingOrConsentDialog?(): boolean;
  updateProfile(cfg: ExternalSelectorConfig): void;
}

export function isUiStatusChromeText(raw: string): boolean {
  const s = (raw ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s || s.length > 96 || /<blindbox_/i.test(s)) {
    return false;
  }
  const clean = s.replace(/[.…!?:]+$/g, "").trim().toLowerCase();
  if (!clean) return false;
  if (
    clean === "hoàn thành" ||
    clean === "đã hoàn thành" ||
    clean === "xong" ||
    clean === "đang suy nghĩ" ||
    clean === "đang tạo" ||
    clean === "đang trả lời" ||
    clean === "đang xử lý" ||
    clean === "đang tải" ||
    clean === "hiển thị quá trình tư duy" ||
    clean === "ẩn quá trình tư duy" ||
    clean === "completed" ||
    clean === "done" ||
    clean === "finished" ||
    clean === "thinking" ||
    clean === "generating" ||
    clean === "working" ||
    clean === "processing" ||
    clean === "loading" ||
    clean === "show thinking" ||
    clean === "hide thinking"
  ) {
    return true;
  }
  return /^(?:đã suy nghĩ(?: trong)?|thought for)\s+\d+/i.test(clean);
}

export class DefaultDomAdapter implements WorkerDomAdapter {
  private profile: DomSelectorProfile;

  constructor(
    private readonly doc: Document = document,
    profile: DomSelectorProfile = DEFAULT_SELECTOR_PROFILE
  ) {
    this.profile = profile;
  }

  public async selectSessionMode(mode: "chat" | "task"): Promise<boolean> {
    const candidates = Array.from(
      this.doc.querySelectorAll<HTMLElement>(
        'button, [role="tab"], [role="radio"], [role="button"]'
      )
    );
    const wantTask = mode === "task";
    let targetBtn: HTMLElement | null = null;
    for (const el of candidates) {
      if (el.closest("model-response, message-content, nav, mat-sidenav")) continue;
      const txt = extractCleanButtonText(el).toLowerCase();
      if (!txt || txt.length > 32) continue;
      if (wantTask) {
        if (txt === "task" || txt === "nhiệm vụ" || txt === "tác vụ") {
          targetBtn = el;
          break;
        }
      } else if (txt === "chat" || txt === "trò chuyện" || txt === "cuộc trò chuyện") {
        targetBtn = el;
        break;
      }
    }
    if (!targetBtn) {
      return false;
    }
    const alreadySelected =
      targetBtn.getAttribute("aria-selected") === "true" ||
      targetBtn.getAttribute("aria-pressed") === "true" ||
      targetBtn.getAttribute("aria-checked") === "true";
    if (!alreadySelected) {
      targetBtn.click();
      await new Promise((r) => setTimeout(r, 100));
    }
    return true;
  }

  public tryAutoApproveTaskPrompt(): boolean {
    const buttons = Array.from(
      this.doc.querySelectorAll<HTMLButtonElement>("button, [role='button']")
    );
    for (const btn of buttons) {
      if (btn.disabled || btn.getAttribute("aria-disabled") === "true") continue;
      if (btn.closest("header, nav, mat-sidenav, .input-area-container")) continue;
      const txt = extractCleanButtonText(btn).toLowerCase();
      if (
        txt === "always allow" ||
        txt === "allow" ||
        txt === "allow once" ||
        txt === "approve" ||
        txt === "connect" ||
        txt === "luôn cho phép" ||
        txt === "cho phép" ||
        txt === "kết nối" ||
        txt === "đồng ý"
      ) {
        this.triggerUserClick(btn);
        return true;
      }
    }
    return false;
  }

  /**
   * Automatically accepts non-auth Gemini onboarding, "Hand off tasks to Gemini",
   * and Connected Apps / Workspace extension permission dialogs so they never block
   * model selection or prompt submission. Strictly skips login/CAPTCHA dialogs.
   */
  public tryDismissOnboardingOrConsentDialog(): boolean {
    const loc = this.doc.defaultView?.location?.href ?? "";
    if (loc.includes("accounts.google.com")) {
      return false;
    }

    const CONSENT_CONTEXT_RE =
      /(hand off tasks|tasks tailored to you|works on your behalf|supervise sensitive tasks|creating content from images|images and files|upload.*files|use your files|connected apps|personal intelligence|gemini apps|welcome to gemini|extensions|google workspace|connect to|allow.*connect|allow.*access|cho phép.*kết nối|kết nối.*ứng dụng|tiện ích mở rộng|bàn giao tác vụ|giao tác vụ|tạo nội dung từ hình ảnh|hình ảnh và tệp|chào mừng.*gemini|quyền truy cập|remote browser)/i;
    const POSITIVE_BTN_RE =
      /^(continue|allow|always allow|allow once|connect|accept|accept all|agree|i agree|got it|get started|confirm|turn on|enable|approve|yes|ok|tiếp tục|cho phép|luôn cho phép|kết nối|chấp nhận|đồng ý|tôi đồng ý|đã hiểu|bắt đầu|xác nhận|bật)$/i;
    const NEGATIVE_BTN_RE =
      /(no thanks|cancel|decline|reject|dismiss|not now|close|never|hủy|không cảm ơn|từ chối|để sau|đóng)/i;

    const hasForbiddenGate = (container: HTMLElement): boolean =>
      Boolean(
        container.querySelector(
          'iframe[src*="recaptcha"], iframe[src*="challenges.cloudflare.com"], .cf-turnstile, input[type="password"]'
        )
      );

    // Auto-close accidental Google Drive Picker modal ("Chọn các tệp" / "Select files") if it ever covers Gemini
    const pickerDialogs = Array.from(
      this.doc.querySelectorAll<HTMLElement>(
        '.picker-dialog, [role="dialog"], [aria-modal="true"]'
      )
    );
    for (const pd of pickerDialogs) {
      const hasDriveFrame = Boolean(pd.querySelector('iframe[src*="docs.google.com/picker"]'));
      const txt = (pd.textContent ?? "").toLowerCase();
      if (hasDriveFrame || txt.includes("chọn các tệp") || txt.includes("select a file")) {
        const closeBtn = pd.querySelector<HTMLElement>(
          'button[aria-label*="Đóng" i], button[aria-label*="Close" i], .picker-dialog-title-close'
        );
        if (closeBtn) {
          closeBtn.click();
          return true;
        }
        this.closeOpenMenuOverlays();
        return true;
      }
    }

    const dialogs = Array.from(
      this.doc.querySelectorAll<HTMLElement>(
        '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], mat-dialog-container, .cdk-overlay-pane'
      )
    );

    for (const dlg of dialogs) {
      // Never touch CAPTCHA/Turnstile/Login dialogs
      if (hasForbiddenGate(dlg)) {
        continue;
      }
      const dlgText = (dlg.textContent ?? "").replace(/\s+/g, " ").trim();
      if (dlgText.length < 15 || !CONSENT_CONTEXT_RE.test(dlgText)) {
        continue;
      }
      const btns = Array.from(dlg.querySelectorAll<HTMLElement>('button, [role="button"]'));
      for (const btn of btns) {
        if ((btn as HTMLButtonElement).disabled || btn.getAttribute("aria-disabled") === "true") {
          continue;
        }
        const label = extractCleanButtonText(btn).trim();
        if (!label || label.length > 40) continue;
        if (NEGATIVE_BTN_RE.test(label)) continue;
        if (POSITIVE_BTN_RE.test(label)) {
          this.triggerUserClick(btn);
          return true;
        }
      }
    }

    // Gemini 4 React/StyleX fallback: some consent modals (e.g. "Creating content from images and files" -> Agree)
    // render as styled overlay <div>s without role="dialog" or mat-dialog-container.
    const allButtons = Array.from(this.doc.querySelectorAll<HTMLElement>('button, [role="button"]'));
    for (const btn of allButtons) {
      if ((btn as HTMLButtonElement).disabled || btn.getAttribute("aria-disabled") === "true") {
        continue;
      }
      if (btn.closest("model-response, message-content, nav, mat-sidenav, header, .input-area-container")) {
        continue;
      }
      const label = extractCleanButtonText(btn).trim();
      if (!label || label.length > 40 || NEGATIVE_BTN_RE.test(label) || !POSITIVE_BTN_RE.test(label)) {
        continue;
      }
      let cur: HTMLElement | null = btn.parentElement;
      for (let depth = 0; depth < 6 && cur && cur !== this.doc.body && cur.tagName?.toUpperCase() !== "MAIN"; depth++) {
        if (hasForbiddenGate(cur)) break;
        const txt = (cur.textContent ?? "").replace(/\s+/g, " ").trim();
        if (txt.length >= 15 && txt.length <= 1400 && CONSENT_CONTEXT_RE.test(txt)) {
          this.triggerUserClick(btn);
          return true;
        }
        cur = cur.parentElement;
      }
    }
    return false;
  }

  public updateProfile(cfg: ExternalSelectorConfig): void {
    this.profile = compileSelectorProfile(cfg);
  }

  public getInputElement(): HTMLElement | null {
    return this.queryFirst<HTMLElement>(this.profile.inputSelector);
  }

  private findComposerContainer(input: HTMLElement | null): HTMLElement | null {
    if (!input) return null;
    const direct =
      input.closest<HTMLElement>(
        ".input-area-container, input-container, .text-input-field, .input-area, fieldset, form, .ds-chat-input-box"
      ) ?? null;
    if (direct) return direct;
    let cur: HTMLElement | null = input.parentElement;
    for (let depth = 0; cur && depth < 6; depth++, cur = cur.parentElement) {
      const tag = cur.tagName?.toUpperCase() ?? "";
      if (tag === "BODY" || tag === "HTML" || tag === "MAIN" || tag === "HEADER" || tag === "NAV") {
        break;
      }
      const btns = Array.from(cur.querySelectorAll<HTMLElement>('button, [role="button"]')).filter(
        (b) => !b.closest("header, nav")
      );
      if (btns.length >= 1) {
        return cur;
      }
    }
    return null;
  }

  public getSubmitButton(): HTMLButtonElement | null {
    const isDisabled = (btn: HTMLButtonElement): boolean => {
      const cls = typeof btn.className === "string" ? btn.className : "";
      return (
        Boolean(btn.disabled) ||
        btn.getAttribute("aria-disabled") === "true" ||
        /(?:^|\s|--|_)disabled(?:\s|$|--)/i.test(cls)
      );
    };
    const hasLayout = (() => {
      try {
        const inp = this.getInputElement();
        if (!inp) return false;
        const r = inp.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      } catch {
        return false;
      }
    })();
    const isVisible = (el: HTMLElement): boolean => {
      if (!hasLayout) return true;
      try {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      } catch {
        return true;
      }
    };
    const isExcludedAction = (btn: HTMLButtonElement): boolean => {
      if (
        btn.closest(
          "header, nav, aside, mat-sidenav, bard-sidenav, conversations-list, conversation-list, .conversations-container, .conversation-items-container, .cdk-overlay-container"
        )
      ) {
        return true;
      }
      const meta = (
        (btn.getAttribute("aria-label") ?? "") +
        " " +
        (btn.getAttribute("mattooltip") ?? "") +
        " " +
        (btn.getAttribute("data-testid") ?? "") +
        " " +
        (btn.getAttribute("data-test-id") ?? "") +
        " " +
        (btn.className ?? "")
      ).toLowerCase();
      return /(microphone|micro|voice|dictate|đọc chính tả|nhập bằng giọng nói|upload|add file|add from drive|thêm tệp|thêm từ drive|google drive|\bdrive\b|đính kèm|attach|tải tệp|tải lên|chọn tệp|nhập mã|import code|screenshot|capture|connector|integration|style|preference|switch model|đổi mô hình|bard-mode-menu|model-selector|sonnet|opus|haiku|fable|effort|expand|collapse|mở rộng|new chat|stop|dừng|ngừng|feedback|phản hồi|report|báo cáo|settings|cài đặt|help|trợ giúp|sổ ghi chú|notebook|canvas|deep research|deepthink|\br1\b|tìm kiếm|\bsearch\b|suy nghĩ sâu|tạo hình ảnh|create image|công cụ|\btools\b|google photos|copy prompt|sao chép|more options|more actions|tùy chọn khác|lựa chọn khác|thao tác khác|thêm tùy chọn|thêm lựa chọn|avatar|google account|tài khoản google|\baccount\b|\bprofile\b|good response|bad response|thumbs|listen|nghe|share|chia sẻ|export|xuất|pin|ghim|delete|xóa|close|đóng|dismiss|cancel|hủy)/i.test(
        meta + " " + extractCleanButtonText(btn).toLowerCase()
      );
    };

    const input = this.getInputElement();
    const composerRoot = this.findComposerContainer(input);

    // 1. Prefer configured submit selectors INSIDE the composer container first (never click sidebar/footer/Avatar buttons!)
    //    If a real Send button exists inside composerRoot but is currently disabled (e.g. ProcessFile still uploading),
    //    return it so injector.ts waits for it to enable instead of clicking an unrelated button!
    let disabledComposerSend: HTMLButtonElement | null = null;
    const searchRoots: Array<Document | HTMLElement> = composerRoot
      ? [composerRoot, this.doc]
      : [this.doc];
    for (const root of searchRoots) {
      for (const rawSel of this.profile.submitSelector.split(",")) {
        const sel = rawSel.trim();
        if (!sel) continue;
        let list: NodeListOf<HTMLButtonElement>;
        try {
          list = root.querySelectorAll<HTMLButtonElement>(sel);
        } catch {
          continue;
        }
        for (const btn of Array.from(list)) {
          if (isExcludedAction(btn) || !isVisible(btn)) continue;
          if (!isDisabled(btn)) return btn;
          if (!disabledComposerSend && (root === composerRoot || !composerRoot)) {
            disabledComposerSend = btn;
          }
        }
      }
      if (disabledComposerSend) return disabledComposerSend;
    }

    // 2. Smart Positional Fallback: locate the rightmost visible enabled action button inside/near the prompt box
    //    (reliably finds Gemini 4 / DeepSeek round ↑ `<div role="button">` / Claude icon send buttons regardless of label!)
    if (composerRoot) {
      const allBtns = Array.from(composerRoot.querySelectorAll<HTMLButtonElement>('button, [role="button"]')).filter(
        (b) => !isExcludedAction(b) && isVisible(b)
      );
      const enabledBtns = allBtns.filter((b) => !isDisabled(b));
      const pool = enabledBtns.length > 0 ? enabledBtns : allBtns;
      if (pool.length > 0) {
        if (hasLayout) {
          pool.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
          return pool[0];
        }
        return pool[pool.length - 1];
      }
    }

    // 3. Coordinate Proximity Fallback (real browser only): find rightmost visible enabled button near input bottom-right
    if (hasLayout && input) {
      const ir = input.getBoundingClientRect();
      const nearby = Array.from(this.doc.querySelectorAll<HTMLButtonElement>('button, [role="button"]')).filter(
        (b) => {
          if (isExcludedAction(b) || isDisabled(b) || !isVisible(b)) return false;
          const r = b.getBoundingClientRect();
          return (
            r.width >= 20 &&
            r.width <= 76 &&
            r.height >= 20 &&
            r.height <= 76 &&
            r.left >= ir.left &&
            r.right <= ir.right + 160 &&
            r.top >= ir.top - 40 &&
            r.bottom <= ir.bottom + 160
          );
        }
      );
      if (nearby.length > 0) {
        nearby.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
        return nearby[0];
      }
    }

    // 4. Final fallback: any matching non-excluded button even if currently disabled (never return Stop or sidebar menu!)
    for (const rawSel of this.profile.submitSelector.split(",")) {
      const sel = rawSel.trim();
      if (!sel) continue;
      try {
        for (const el of Array.from(this.doc.querySelectorAll<HTMLButtonElement>(sel))) {
          if (!isExcludedAction(el)) return el;
        }
      } catch {
        // ignore invalid selector
      }
    }
    return null;
  }

  public getFileInput(): HTMLInputElement | null {
    return this.queryFirst<HTMLInputElement>(this.profile.fileInputSelector);
  }

  public getDropZone(): HTMLElement | null {
    return this.queryFirst<HTMLElement>(this.profile.dropZoneSelector);
  }

  public getResponseContainer(): HTMLElement {
    return (
      this.queryFirst<HTMLElement>(this.profile.responseContainerSelector) ??
      this.doc.body
    );
  }

  public isStreaming(): boolean {
    const hasLayout = (() => {
      try {
        const inp = this.getInputElement();
        if (!inp) return false;
        const r = inp.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      } catch {
        return false;
      }
    })();
    for (const rawSel of this.profile.streamingIndicatorSelector.split(",")) {
      const sel = rawSel.trim();
      if (!sel) continue;
      try {
        const nodes = this.doc.querySelectorAll<HTMLElement>(sel);
        for (const el of Array.from(nodes)) {
          if (el.closest("header, nav, mat-sidenav, bard-sidenav")) continue;
          if (!hasLayout) return true;
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) return true;
        }
      } catch {
        // ignore
      }
    }
    const inp = this.getInputElement();
    const inpEmpty = inp
      ? (((inp as HTMLTextAreaElement).value ?? inp.textContent ?? "").trim().length === 0)
      : false;
    if (inpEmpty && inp) {
      const box = this.findComposerContainer(inp);
      if (box) {
        for (const el of Array.from(box.querySelectorAll<HTMLElement>('button, [role="button"]'))) {
          if (el.closest("header, nav")) continue;
          if (hasLayout) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
          }
          const meta = (
            (el.getAttribute("aria-label") ?? "") +
            " " +
            (el.getAttribute("data-testid") ?? "") +
            " " +
            (el.className ?? "")
          ).toLowerCase();
          if (/\b(stop|dừng|ngừng|abort)\b/i.test(meta)) return true;
          // DeepSeek renders an unlabeled square <rect> inside <div role="button"> while streaming
          const svg = el.querySelector("svg");
          if (svg && (el.textContent ?? "").trim() === "" && svg.querySelector("rect") && !svg.querySelector("circle")) {
            return true;
          }
        }
      }
    }
    return false;
  }

  public getLatestResponseText(expectedNonce?: string): string {
    const userTurns = this.doc.querySelectorAll<HTMLElement>(
      'user-query, [data-turn-role="user"], [data-message-author-role="user"], [data-testid="user-message"]'
    );
    const lastUserTurn = userTurns.length > 0 ? userTurns[userTurns.length - 1] : null;
    const isBeforeLastUserTurn = (el: HTMLElement): boolean => {
      if (!lastUserTurn || el === lastUserTurn) return false;
      try {
        // DOCUMENT_POSITION_PRECEDING (2) means `el` appears earlier in the DOM than `lastUserTurn`
        return Boolean(lastUserTurn.compareDocumentPosition(el) & 2);
      } catch {
        return false;
      }
    };

    const items = Array.from(
      this.doc.querySelectorAll<HTMLElement>(this.profile.responseItemSelector)
    ).filter((el) => !el.closest("model-thoughts, thoughts-container, response-thoughts, [data-turn-role='user'], user-query"));
    if (items.length > 0 && expectedNonce && expectedNonce.trim().length > 0) {
      const needle = expectedNonce.trim();
      for (let i = items.length - 1; i >= 0; i--) {
        if (isBeforeLastUserTurn(items[i])) break;
        const candidate = extractResponsePreservingCode(items[i]);
        if (candidate.includes(needle)) {
          return candidate;
        }
      }
    }

    // Universal Gemini 4 (React/StyleX) & future-UI fallback:
    // Locate the assistant's latest turn container inside <main> that holds <blindbox_*> output
    // WITHOUT matching our own prompt bubble or older turns' completed tags.
    const root =
      this.doc.querySelector<HTMLElement>("main") ??
      this.doc.body;
    if (!root) return "";

    const isPromptBubbleOrEditor = (el: HTMLElement, txt: string): boolean => {
      if (
        el.closest(
          'rich-textarea, .ql-editor, [contenteditable="true"], textarea, user-query, [data-message-author-role="user"], [data-turn-role="user"], header, nav, mat-sidenav, bard-sidenav'
        )
      ) {
        return true;
      }
      // Exclude any container that wraps our own injected system/user/followup prompt text
      if (
        txt.includes("You are OrbitAgents,") ||
        txt.includes("OrbitAgents IDE Assistant (") ||
        txt.includes("Protocol (job_id=") ||
        txt.includes("Output format (job_id=") ||
        txt.includes("[ORBITAGENTS") ||
        txt.includes("[SYSTEM EXECUTION CONTRACT") ||
        txt.includes("[TASK INSTRUCTION]") ||
        txt.includes("[USER REQUEST]") ||
        txt.includes("[LOCAL TOOL RESULTS") ||
        txt.includes("[REQUESTED CONTEXT]") ||
        txt.includes("[PRE-LOADED FILE OUTLINES") ||
        txt.includes("[REPO SYMBOL MAP]") ||
        txt.includes("[FOLLOW-UP TURN") ||
        txt.includes("[TURN ") ||
        /\[T\d+\/\d+\s+job_id="/.test(txt) ||
        txt.includes("[NEW USER MESSAGE") ||
        txt.includes("[CRUD APPLY ERROR]") ||
        txt.includes("[AUTO-FIX ATTEMPT") ||
        txt.includes("[AUTO-VERIFY FAILED") ||
        txt.includes("[SELF-HEAL ") ||
        txt.includes('question="..." options="Opt A|Opt B"') ||
        txt.includes('options="Choice 1 (Recommended)|Choice 2"') ||
        txt.includes("Workflow (Antigravity Step-by-Step Protocol):") ||
        txt.includes("MANDATORY OUTPUT TAGS for this turn:") ||
        txt.includes("Tiếp tục hoàn thành tác vụ với job_id=")
      ) {
        return true;
      }
      return false;
    };

    const candidates = Array.from(
      root.querySelectorAll<HTMLElement>(
        'article, section, [role="article"], [data-message-id], [data-turn-role="model"], [class*="markdown"], [class*="response"], div'
      )
    );

    const findBestTurn = (requireNonce: string | null): HTMLElement | null => {
      let bestTier3: HTMLElement | null = null;
      let bestTier2: HTMLElement | null = null;
      let bestTier1: HTMLElement | null = null;
      for (let i = candidates.length - 1; i >= 0; i--) {
        const el = candidates[i];
        if (el === root || el.tagName === "BODY" || el.tagName === "MAIN") continue;
        const rawTxt = el.textContent ?? "";
        if (rawTxt.length < 20 || rawTxt.length > 600_000) continue;
        if (requireNonce && !rawTxt.includes(requireNonce)) continue;
        const hasTag = requireNonce
          ? /<blindbox_(?:out|ops|request|error)\b/i.test(rawTxt)
          : /<(?:blindbox_(?:out|ops|request|error)|file_write|file_patch)\b/i.test(rawTxt);
        if (!hasTag) continue;
        if (isPromptBubbleOrEditor(el, rawTxt)) continue;

        const hasFullTurn =
          /<\/blindbox_summary>/i.test(rawTxt) ||
          /<\/blindbox_request>/i.test(rawTxt) ||
          /<\/blindbox_error>/i.test(rawTxt);
        if (hasFullTurn) {
          bestTier3 = el;
          break;
        }
        if (!bestTier2 && /<\/(?:blindbox_(?:out|ops)|file_write|file_patch)>/i.test(rawTxt)) {
          bestTier2 = el;
        } else if (!bestTier1) {
          bestTier1 = el;
        }
      }

      const chosen = bestTier3 ?? bestTier2 ?? bestTier1;
      if (!bestTier3 && !bestTier2 && chosen) {
        let turnRoot = chosen;
        let parent = turnRoot.parentElement;
        while (parent && parent !== root && parent.tagName !== "BODY" && parent.tagName !== "MAIN") {
          const pTxt = parent.textContent ?? "";
          if (pTxt.length > 600_000 || isPromptBubbleOrEditor(parent, pTxt)) {
            break;
          }
          turnRoot = parent;
          parent = turnRoot.parentElement;
        }
        return turnRoot;
      }
      return chosen;
    };

    // Pass 1 (Multi-turn safe): if expectedNonce is known, match ONLY the current turn's container
    // BEFORE falling back to un-nonced items so a trailing status chip ("Hoàn thành") never shadows it!
    if (expectedNonce && expectedNonce.trim().length > 0) {
      const exactTurn = findBestTurn(expectedNonce.trim());
      if (exactTurn) {
        return extractResponsePreservingCode(exactTurn);
      }
    }

    // Un-nonced response items after lastUserTurn: skip standalone UI status chips ("Hoàn thành", "Completed", etc.)
    // and prefer explicit <blindbox_*> items or the longest substantive response body.
    if (items.length > 0) {
      let bestTagged = "";
      let bestPlain = "";
      for (let i = items.length - 1; i >= 0; i--) {
        if (isBeforeLastUserTurn(items[i])) break;
        const text = extractResponsePreservingCode(items[i]);
        const trimmed = text.trim();
        if (!trimmed || isUiStatusChromeText(trimmed)) continue;
        if (!bestTagged && /<blindbox_/i.test(trimmed)) {
          bestTagged = text;
        }
        if (trimmed.length > bestPlain.trim().length) {
          bestPlain = text;
        }
      }
      if (bestTagged) return bestTagged;
      if (bestPlain) return bestPlain;
    }

    if (expectedNonce && expectedNonce.trim().length > 0) {
      return "";
    }

    // Pass 2 (Generic / Turn 1 / pre-turn snapshot): match latest assistant turn with blindbox tags
    const latestTurn = findBestTurn(null);
    if (latestTurn) {
      return extractResponsePreservingCode(latestTurn);
    }

    // Pass 3 (Plain-text/Markdown assistant turn rescue on any Gemini/Claude/DeepSeek layout):
    // Even if response has zero XML tags and responseItemSelector missed custom container names, extract
    // the longest non-status assistant bubble after the last user query.
    const fallbackTurns = Array.from(
      root.querySelectorAll<HTMLElement>(
        'model-response, [data-turn-role="model"], [data-message-author-role="assistant"], [data-testid="assistant-message"], .font-claude-response, .font-claude-message, .ds-markdown, .markdown-main-panel, message-content'
      )
    );
    let bestFallback = "";
    for (let i = fallbackTurns.length - 1; i >= 0; i--) {
      const el = fallbackTurns[i];
      if (isBeforeLastUserTurn(el)) break;
      const raw = el.textContent ?? "";
      if (raw.trim().length === 0 || isPromptBubbleOrEditor(el, raw)) continue;
      if (el.closest("model-thoughts, thoughts-container, response-thoughts")) continue;
      const extracted = extractResponsePreservingCode(el);
      const trimmed = extracted.trim();
      if (trimmed.length > 0 && !isUiStatusChromeText(trimmed) && trimmed.length > bestFallback.trim().length) {
        bestFallback = extracted;
      }
    }
    if (bestFallback) {
      return bestFallback;
    }

    return "";
  }

  public clickNewChat(): boolean {
    const btn = this.queryFirst<HTMLElement>(this.profile.newChatButtonSelector);
    if (!btn) return false;
    btn.click();
    return true;
  }

  private findModelPickerButton(): HTMLElement | null {
    const selectors = this.profile.modelPickerSelector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return findModelPickerElement(this.doc, selectors);
  }

  private findMenuOptionItems(): HTMLElement[] {
    const selectors = [
      this.profile.modelOptionSelector,
      '.cdk-overlay-container [role="menuitem"]',
      '.cdk-overlay-container [role="menuitemradio"]',
      '.cdk-overlay-container [role="menuitemcheckbox"]',
      '.cdk-overlay-container [role="option"]',
      ".cdk-overlay-container button",
      ".cdk-overlay-container .mat-mdc-menu-item",
      '.cdk-overlay-container [tabindex="0"]',
      ".cdk-overlay-container mat-list-item",
      '[role="menu"] [role="menuitem"]',
      '[role="menu"] [role="option"]',
      '[role="menu"] button',
      '[role="listbox"] [role="option"]',
      '[data-radix-popper-content-wrapper] [role="menuitem"]',
      '[data-radix-popper-content-wrapper] [role="option"]',
      '[data-radix-popper-content-wrapper] button',
      "mat-bottom-sheet-container button",
      'mat-bottom-sheet-container [role="menuitem"]',
      '[role="dialog"] button',
    ]
      .filter((s) => s.trim().length > 0)
      .join(", ");
    const seen = new Set<HTMLElement>();
    const out: HTMLElement[] = [];
    for (const el of this.doc.querySelectorAll<HTMLElement>(selectors)) {
      if (el.closest("nav, mat-sidenav, bard-sidenav, aside, header")) {
        continue;
      }
      if (!seen.has(el)) {
        const itemTxt = extractCleanButtonText(el).toLowerCase();
        // Never allow pre-mounted upload/Drive menu items to be clicked during model selection
        if (
          /(tải tệp|thêm từ drive|add from drive|upload file|google drive|nhập mã|import code|google photos)/i.test(
            itemTxt
          )
        ) {
          continue;
        }
        seen.add(el);
        out.push(el);
      }
    }
    return out;
  }

  private isModelOrThinkingItem(text: string): boolean {
    const c = text.toLowerCase().replace(/\s+/g, " ").trim();
    if (!c) return false;
    return /(auto|tự động|helium|\bheli\b|hydrogen|neon|carbon|everyday|deeper|trợ giúp|hỗ trợ|phân tích|chuyên sâu|thinking level|mức độ|cấp độ|suy luận|tư duy|suy nghĩ|2\.5|flash|pro|claude|sonnet|opus|haiku|fable|extended|effort|deepseek|deepthink|\br1\b|\bv3\b)/i.test(
      c
    );
  }

  private async openPickerAndWaitForMenu(picker: HTMLElement): Promise<HTMLElement[]> {
    const hasModelMenu = (): boolean =>
      this.findMenuOptionItems().some((el) =>
        this.isModelOrThinkingItem(extractCleanButtonText(el))
      );

    const pollMenu = async (maxMs: number): Promise<boolean> => {
      const deadline = Date.now() + maxMs;
      while (Date.now() < deadline) {
        if (hasModelMenu()) return true;
        await new Promise((r) => setTimeout(r, 120));
      }
      return hasModelMenu();
    };

    // Attempt 1: clean focus + native click (avoids double-toggle on MatMenuTrigger)
    try {
      picker.focus?.();
    } catch {
      // ignore focus error
    }
    picker.click();
    if (await pollMenu(900)) {
      return this.findMenuOptionItems();
    }

    // Attempt 2: full pointer/mouse sequence + click
    this.triggerUserClick(picker);
    if (await pollMenu(800)) {
      return this.findMenuOptionItems();
    }

    // Attempt 3: keyboard Enter / Space activation
    try {
      picker.focus?.();
      const win = this.doc.defaultView as (Window & typeof globalThis) | null;
      const KeyEv =
        win?.KeyboardEvent ??
        (globalThis as unknown as { KeyboardEvent?: typeof KeyboardEvent }).KeyboardEvent ??
        win?.Event ??
        globalThis.Event;
      for (const key of ["Enter", " "]) {
        picker.dispatchEvent(
          new KeyEv("keydown", { key, code: key === "Enter" ? "Enter" : "Space", bubbles: true })
        );
        picker.dispatchEvent(
          new KeyEv("keyup", { key, code: key === "Enter" ? "Enter" : "Space", bubbles: true })
        );
      }
    } catch {
      // ignore keyboard fallback error
    }
    await pollMenu(600);
    return this.findMenuOptionItems();
  }

  private buildOverlayDiag(picker: HTMLElement): string {
    const nPickers = this.doc.querySelectorAll(
      'button[data-test-id="bard-mode-menu-button"], bard-mode-switcher button'
    ).length;
    let vis = "0x0";
    try {
      const r = picker.getBoundingClientRect();
      vis = `${Math.round(r.width)}x${Math.round(r.height)}`;
    } catch {
      // ignore
    }
    const exp = picker.getAttribute("aria-expanded") ?? "none";
    const dis =
      Boolean((picker as HTMLButtonElement).disabled) ||
      picker.getAttribute("aria-disabled") === "true";
    const rawOverlay = (this.doc.querySelector(".cdk-overlay-container")?.textContent ?? "")
      .replace(/tải tệp lên|thêm từ drive|upload files|add from drive/gi, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 100);
    return `nPickers=${nPickers};vis=${vis};exp=${exp};dis=${dis};overlay=${rawOverlay}`;
  }

  private triggerUserClick(el: HTMLElement): void {
    const win = this.doc.defaultView as (Window & typeof globalThis) | null;
    const MouseEv =
      win?.MouseEvent ??
      (globalThis as unknown as { MouseEvent?: typeof MouseEvent }).MouseEvent ??
      win?.Event ??
      globalThis.Event;
    for (const evName of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
      try {
        el.dispatchEvent(new MouseEv(evName, { bubbles: true, cancelable: true }));
      } catch {
        // ignore synthetic event errors
      }
    }
    el.click();
  }

  private findDeepSeekDeepThinkButton(): HTMLElement | null {
    const btns = this.doc.querySelectorAll<HTMLElement>('button, [role="button"]');
    for (const btn of btns) {
      if (btn.closest("header, nav")) continue;
      const txt = extractCleanButtonText(btn).toLowerCase();
      if (/\b(deepthink|r1|suy nghĩ sâu)\b/i.test(txt) && txt.length <= 40) {
        return btn;
      }
    }
    return null;
  }

  private findDeepSeekSearchButton(): HTMLElement | null {
    const btns = this.doc.querySelectorAll<HTMLElement>('button, [role="button"]');
    for (const btn of btns) {
      if (btn.closest("header, nav")) continue;
      const txt = extractCleanButtonText(btn).toLowerCase();
      if (/^(search|web search|tìm kiếm|tìm web)$/i.test(txt.trim())) {
        return btn;
      }
    }
    return null;
  }

  private isDeepThinkSelected(btn: HTMLElement | null): boolean {
    if (!btn) return false;
    if (
      btn.getAttribute("aria-pressed") === "true" ||
      btn.getAttribute("aria-checked") === "true" ||
      btn.getAttribute("aria-selected") === "true" ||
      btn.getAttribute("data-state") === "checked" ||
      btn.getAttribute("data-state") === "on"
    ) {
      return true;
    }
    const cls = (btn.className ?? "").toLowerCase();
    return /\b(selected|active|checked|ds-toggle-button--selected)\b/.test(cls);
  }

  public getActiveModelName(): string | null {
    const provider = detectProviderFromUrl(this.doc.location?.href);
    if (provider === "deepseek") {
      const url = (this.doc.location?.href ?? "").toLowerCase();
      if (url.includes("/sign_in") || url.includes("/login") || !this.getInputElement()) {
        return null;
      }
      const deepThinkBtn = this.findDeepSeekDeepThinkButton();
      return this.isDeepThinkSelected(deepThinkBtn) ? "DeepSeek R1" : "DeepSeek V3";
    }
    const picker = this.findModelPickerButton();
    if (!picker) return null;
    const raw = extractCleanButtonText(picker);
    return raw || null;
  }

  public async selectModel(targetModel: string): Promise<boolean> {
    const res = await this.selectModelDetailed(targetModel);
    return res.ok;
  }

  public async discoverAvailableModels(openMenuIfClosed = true): Promise<DiscoveredModel[]> {
    const url = (this.doc.location?.href ?? "").toLowerCase();
    const provider = detectProviderFromUrl(url);
    if (provider === "deepseek") {
      if (url.includes("/sign_in") || url.includes("/login") || !this.getInputElement()) {
        return [];
      }
      const deepThinkBtn = this.findDeepSeekDeepThinkButton();
      const searchBtn = this.findDeepSeekSearchButton();
      const r1Selected = this.isDeepThinkSelected(deepThinkBtn);
      const searchOn = this.isDeepThinkSelected(searchBtn);
      return [
        {
          id: "deepseek:v3",
          provider: "deepseek",
          name: "DeepSeek V3",
          display_name: "DeepSeek V3",
          subtitle: searchOn ? "Fast chat · Web Search ON" : "Fast chat (Standard)",
          tier: "fast",
          supports_effort: false,
          efforts: [],
          aliases: ["V3", "DeepSeek Chat", "DeepSeek V3"],
          locked: false,
          selected: !r1Selected,
        },
        {
          id: "deepseek:r1",
          provider: "deepseek",
          name: "DeepSeek R1",
          display_name: "DeepSeek R1",
          subtitle: searchOn ? "DeepThink Reasoning · Web Search ON" : "DeepThink Reasoning",
          tier: "pro",
          supports_effort: false,
          efforts: [],
          aliases: ["R1", "DeepThink", "DeepSeek Reasoner", "DeepSeek R1"],
          locked: false,
          selected: r1Selected,
        },
      ];
    }
    if (provider === "claude") {
      if (url.includes("/login") || url.includes("/onboarding") || !this.getInputElement()) {
        return [];
      }
      let items = this.findMenuOptionItems();
      const picker = this.findModelPickerButton();
      let openedHere = false;
      if (items.length === 0 && openMenuIfClosed && picker) {
        items = await this.openPickerAndWaitForMenu(picker);
        openedHere = true;
      }
      const { models } = extractCatalogFromMenuItems(items, "claude");
      const claudeCtrl = this.detectClaudeEffortControls();
      if (openedHere) {
        this.closeOpenMenuOverlays();
      }
      const applyClaudeEffortMeta = (list: DiscoveredModel[]): DiscoveredModel[] =>
        list.map((m) => {
          const isHaiku = m.name.toLowerCase().includes("haiku") || m.tier === "fast";
          if (isHaiku) {
            return { ...m, supports_effort: false, efforts: [] };
          }
          if (claudeCtrl.efforts.length > 0) {
            return { ...m, supports_effort: true, efforts: claudeCtrl.efforts };
          }
          return m;
        });
      if (models.length > 0) {
        return applyClaudeEffortMeta(models);
      }
      const activeClaude = (picker ? extractCleanButtonText(picker) : "") || "Claude Sonnet 4";
      const actLow = activeClaude.toLowerCase();
      return applyClaudeEffortMeta([
        {
          id: "claude:sonnet-4",
          provider: "claude",
          name: actLow.includes("sonnet") ? activeClaude : "Claude Sonnet 4",
          display_name: actLow.includes("sonnet") ? activeClaude : "Claude Sonnet 4",
          subtitle: "Balanced coding & reasoning",
          tier: "pro",
          supports_effort: true,
          efforts: defaultEffortsForModel("claude", "pro", "Claude Sonnet 4"),
          aliases: ["Claude Sonnet", "Sonnet 4", activeClaude],
          locked: false,
          selected: !actLow.includes("opus") && !actLow.includes("haiku"),
        },
        {
          id: "claude:opus-4",
          provider: "claude",
          name: actLow.includes("opus") ? activeClaude : "Claude Opus 4",
          display_name: actLow.includes("opus") ? activeClaude : "Claude Opus 4",
          subtitle: "Deep architecture & analysis",
          tier: "ultra",
          supports_effort: true,
          efforts: defaultEffortsForModel("claude", "ultra", "Claude Opus 4"),
          aliases: ["Claude Opus", "Opus 4"],
          locked: false,
          selected: actLow.includes("opus"),
        },
        {
          id: "claude:haiku",
          provider: "claude",
          name: actLow.includes("haiku") ? activeClaude : "Claude Haiku",
          display_name: actLow.includes("haiku") ? activeClaude : "Claude Haiku",
          subtitle: "Fast everyday responses",
          tier: "fast",
          supports_effort: false,
          efforts: [],
          aliases: ["Claude Haiku", "Haiku"],
          locked: false,
          selected: actLow.includes("haiku"),
        },
      ]);
    }

    let items = this.findMenuOptionItems();
    const hadOpenMenu = items.some((el) => this.isModelOrThinkingItem(extractCleanButtonText(el)));
    let openedHere = false;

    if (!hadOpenMenu && openMenuIfClosed) {
      const picker = this.findModelPickerButton();
      if (picker) {
        items = await this.openPickerAndWaitForMenu(picker);
        openedHere = true;
      }
    }

    const { models, hasThinkingSubmenu } = extractCatalogFromMenuItems(items, provider);
    if (provider === "gemini" && models.length > 0 && openMenuIfClosed && hasThinkingSubmenu) {
      const liveEfforts = await this.scrapeGeminiThinkingEfforts(items);
      if (liveEfforts.length > 0) {
        for (const m of models) {
          if (m.selected && m.tier !== "auto" && m.tier !== "ultra") {
            m.supports_effort = true;
            m.efforts = liveEfforts;
          }
        }
      }
    }
    if (openedHere) {
      this.closeOpenMenuOverlays();
    }
    if (models.length > 0) {
      return models;
    }
    return scrapePassiveModelsFromDom(this.doc);
  }

  private detectClaudeEffortControls(): {
    efforts: string[];
    buttonsByLabel: Map<string, HTMLElement>;
    thinkingToggle: HTMLElement | null;
  } {
    const buttonsByLabel = new Map<string, HTMLElement>();
    const efforts: string[] = [];
    let thinkingToggle: HTMLElement | null = null;
    const candidates = Array.from(
      this.doc.querySelectorAll<HTMLElement>(
        '[data-testid*="effort" i] button, [data-testid*="thinking" i], button[aria-label*="thinking" i], [role="radiogroup"] button, [role="menuitem"], [role="option"], button'
      )
    );
    for (const el of candidates) {
      if (el.closest("nav, header")) continue;
      const aria = (el.getAttribute("aria-label") ?? "").toLowerCase();
      const testId = (el.getAttribute("data-testid") ?? "").toLowerCase();
      const txt = extractCleanButtonText(el);
      const low = txt.toLowerCase();
      if (
        !thinkingToggle &&
        (testId.includes("thinking") ||
          aria.includes("extended thinking") ||
          aria.includes("thinking") ||
          /^extended(?:\s+thinking)?$/i.test(low))
      ) {
        thinkingToggle = el;
      }
      if (txt.length > 0 && txt.length <= 28 && !/claude|sonnet|opus|haiku/i.test(low)) {
        const eff = parseModelEffort(txt);
        const canon = canonicalEffortLabel(eff);
        if (
          canon &&
          (eff === "minimal" || eff === "low" || eff === "medium" || eff === "high" || eff === "xhigh" || eff === "max")
        ) {
          if (!buttonsByLabel.has(canon)) {
            buttonsByLabel.set(canon, el);
            efforts.push(canon);
          }
        }
      }
    }
    if (efforts.length >= 2) {
      return { efforts, buttonsByLabel, thinkingToggle };
    }
    if (thinkingToggle) {
      return { efforts: ["Standard", "Extended"], buttonsByLabel, thinkingToggle };
    }
    return { efforts: [], buttonsByLabel, thinkingToggle: null };
  }

  private async scrapeGeminiThinkingEfforts(items: HTMLElement[]): Promise<string[]> {
    const thinkingItem = items.find((el) => {
      const txt = extractCleanButtonText(el).toLowerCase();
      if (
        !txt ||
        txt.includes("hydrogen") ||
        txt.includes("helium") ||
        txt.includes("neon") ||
        txt.includes("carbon") ||
        txt.includes("auto") ||
        txt.includes("tải tệp") ||
        txt.includes("upload")
      ) {
        return false;
      }
      return THINKING_MENU_RE.test(txt);
    });
    if (!thinkingItem) return [];
    let found = extractEffortLabelsFromMenuItems(this.findMenuOptionItems());
    if (found.length >= 2) return found;

    const win = this.doc.defaultView as (Window & typeof globalThis) | null;
    const MouseEv =
      win?.MouseEvent ??
      (globalThis as unknown as { MouseEvent?: typeof MouseEvent }).MouseEvent ??
      win?.Event ??
      globalThis.Event;
    for (const evName of ["pointerenter", "mouseenter", "mouseover"]) {
      try {
        thinkingItem.dispatchEvent(new MouseEv(evName, { bubbles: true }));
      } catch {
        // ignore hover errors
      }
    }
    thinkingItem.click();
    const dl = Date.now() + 320;
    while (Date.now() < dl) {
      found = extractEffortLabelsFromMenuItems(this.findMenuOptionItems());
      if (found.length >= 2) return found;
      await new Promise((r) => setTimeout(r, 60));
    }
    return extractEffortLabelsFromMenuItems(this.findMenuOptionItems());
  }

  public async selectModelDetailed(targetModel: string): Promise<ModelSelectResult> {
    const cleanTarget = targetModel.trim();
    const diagParts: string[] = [`target=${cleanTarget}`];
    if (!cleanTarget) {
      diagParts.push("empty_target");
      return {
        ok: true,
        active_model: this.getActiveModelName(),
        verified_effort: null,
        picker_found: true,
        base_matched: true,
        effort_matched: true,
        diag: diagParts.join(";").slice(0, 350),
      };
    }

    const provider = detectProviderFromUrl(this.doc.location?.href);
    const t = cleanTarget.toLowerCase();
    // Critical guard: NEVER attempt to select a Claude/DeepSeek model on a Gemini tab (or vice versa),
    // which previously caused Gemini tabs to fail lookup and downgrade to "Auto"!
    const targetProvider: ProviderId =
      /\b(claude|sonnet|opus|haiku|fable)\b/i.test(t)
        ? "claude"
        : /\b(deepseek|deepthink|r1|v3)\b/i.test(t)
          ? "deepseek"
          : "gemini";
    if (provider !== targetProvider) {
      return {
        ok: true,
        active_model: this.getActiveModelName(),
        verified_effort: null,
        picker_found: false,
        base_matched: false,
        effort_matched: true,
        diag: `provider_mismatch_skip(tab=${provider},target=${targetProvider})`,
      };
    }
    if (provider === "deepseek") {
      const wantR1 = /\b(r1|deepthink|reasoner)\b/i.test(t);
      const wantSearch = /\b(search|web search|tìm kiếm)\b/i.test(t);
      const deepThinkBtn = this.findDeepSeekDeepThinkButton();
      const searchBtn = this.findDeepSeekSearchButton();
      const curR1 = this.isDeepThinkSelected(deepThinkBtn);
      const curSearch = this.isDeepThinkSelected(searchBtn);
      if (deepThinkBtn && wantR1 !== curR1) {
        this.triggerUserClick(deepThinkBtn);
        await new Promise((r) => setTimeout(r, 140));
      }
      if (searchBtn && wantSearch !== curSearch) {
        this.triggerUserClick(searchBtn);
        await new Promise((r) => setTimeout(r, 140));
      }
      const afterName = this.getActiveModelName() ?? (wantR1 ? "DeepSeek R1" : "DeepSeek V3");
      const searchAfter = this.isDeepThinkSelected(this.findDeepSeekSearchButton());
      return {
        ok: true,
        active_model: afterName,
        verified_effort: searchAfter ? "Search" : "Standard",
        picker_found: Boolean(deepThinkBtn || searchBtn),
        base_matched: true,
        effort_matched: true,
        discovered_models: await this.discoverAvailableModels(false),
        diag: `deepseek_toggle(wantR1=${wantR1},wantSearch=${wantSearch},after=${afterName},search=${searchAfter})`,
      };
    }
    const targetTier: SemanticModelTier = resolveSemanticTier(cleanTarget);
    const effort: EffortLevel | null = parseModelEffort(cleanTarget);
    const cleanBaseTarget = stripEffortSuffix(cleanTarget).toLowerCase();
    let discoveredModels: DiscoveredModel[] | undefined;

    if (provider === "claude") {
      const picker = this.findModelPickerButton();
      let baseMatchedClaude = false;
      let effortMatchedClaude = !effort;
      let verifiedEffortClaude: string | null = null;
      if (picker) {
        const curName = extractCleanButtonText(picker).toLowerCase();
        const curCanon = extractCanonicalClaudeModelName(curName)?.title.toLowerCase() ?? curName;
        const targetCanon = extractCanonicalClaudeModelName(cleanBaseTarget)?.title.toLowerCase() ?? cleanBaseTarget;
        if (
          (cleanBaseTarget && curName.includes(cleanBaseTarget)) ||
          (targetCanon && curCanon === targetCanon)
        ) {
          baseMatchedClaude = true;
        } else {
          const opts = await this.openPickerAndWaitForMenu(picker);
          let bestOpt: HTMLElement | null = null;
          let bestS = 0;
          for (const opt of opts) {
            const ot = extractCleanButtonText(opt).toLowerCase();
            if (!ot || isClaudeJunkEntry(ot)) continue;
            const optCanon = extractCanonicalClaudeModelName(ot)?.title.toLowerCase() ?? "";
            if (cleanBaseTarget && (ot.includes(cleanBaseTarget) || (targetCanon && optCanon === targetCanon))) {
              bestOpt = opt;
              bestS = 100;
              break;
            }
            if ((ot.includes("opus") && t.includes("opus")) || (ot.includes("sonnet") && t.includes("sonnet")) || (ot.includes("haiku") && t.includes("haiku"))) {
              bestOpt = opt;
              bestS = 90;
            }
          }
          if (bestOpt && bestS > 0) {
            this.triggerUserClick(bestOpt);
            baseMatchedClaude = true;
            await new Promise((r) => setTimeout(r, 160));
          }
        }
      }
      if (effort && !cleanBaseTarget.includes("haiku")) {
        const ctrl = this.detectClaudeEffortControls();
        const canon = canonicalEffortLabel(effort);
        const btn = canon ? ctrl.buttonsByLabel.get(canon) : undefined;
        if (btn) {
          this.triggerUserClick(btn);
          effortMatchedClaude = true;
          verifiedEffortClaude = canon;
        } else if (ctrl.thinkingToggle && (effort === "extended" || effort === "standard")) {
          const isOn = this.isDeepThinkSelected(ctrl.thinkingToggle);
          const wantOn = effort === "extended";
          if (isOn !== wantOn) {
            this.triggerUserClick(ctrl.thinkingToggle);
          }
          effortMatchedClaude = true;
          verifiedEffortClaude = wantOn ? "Extended" : "Standard";
        }
      }
      this.closeOpenMenuOverlays();
      const afterClaude = this.getActiveModelName();
      return {
        ok: baseMatchedClaude || Boolean(afterClaude),
        active_model: afterClaude,
        verified_effort: verifiedEffortClaude,
        picker_found: Boolean(picker),
        base_matched: baseMatchedClaude,
        effort_matched: effortMatchedClaude,
        discovered_models: await this.discoverAvailableModels(false),
        diag: `claude_select(target=${cleanBaseTarget},effort=${verifiedEffortClaude ?? "none"})`,
      };
    }

    const scoreBaseCandidate = (candidate: string): number => {
      const c = candidate.toLowerCase().replace(/\s+/g, " ").trim();
      if (
        !c ||
        c.includes("thinking level") ||
        c.includes("mức độ") ||
        c.includes("cấp độ")
      ) {
        return 0;
      }
      if (c === t || (cleanBaseTarget && stripEffortSuffix(c).toLowerCase() === cleanBaseTarget)) {
        return 100;
      }
      const candTier = resolveSemanticTier(c);
      if (targetTier !== "custom" && candTier === targetTier) {
        if (effort) {
          if (
            c.includes(effort) ||
            (effort === "high" && /\bcao\b/.test(c)) ||
            (effort === "medium" && c.includes("trung bình")) ||
            (effort === "low" && c.includes("thấp"))
          ) {
            return 98;
          }
          if (/\b(low|medium|med|high|thấp|trung bình|cao)\b/i.test(c)) {
            return 70;
          }
        }
        return targetTier === "auto" ? 98 : 96;
      }
      if (cleanBaseTarget && c.includes(cleanBaseTarget)) return 90;
      return c.includes(t) ? 88 : 0;
    };

    const scoreEffortCandidate = (
      candidate: string,
      level: EffortLevel
    ): number => {
      const c = candidate.toLowerCase().replace(/\s+/g, " ").trim();
      if (
        !c ||
        c.includes("thinking level") ||
        c.includes("mức độ") ||
        c.includes("cấp độ") ||
        c.includes("hydrogen") ||
        c.includes("helium") ||
        c.includes("neon") ||
        c.includes("carbon") ||
        c.includes("everyday") ||
        c.includes("deeper") ||
        c.includes("phân tích") ||
        c.includes("trợ giúp") ||
        /\bauto\b/.test(c)
      ) {
        return 0;
      }
      if (level === "minimal") {
        return c.startsWith("minimal") || c.includes("tối thiểu") ? 98 : 0;
      }
      if (level === "xhigh") {
        return c.startsWith("xhigh") || c.includes("x-high") || c.includes("extra high") || c.includes("cực cao")
          ? 98
          : 0;
      }
      if (level === "max") {
        return c.startsWith("max") || c.includes("tối đa") ? 98 : 0;
      }
      if (level === "extended") {
        return c.includes("extended") ? 98 : 0;
      }
      if (level === "standard") {
        return c.startsWith("standard") ? 98 : 0;
      }
      if (level === "low") {
        return c.startsWith("low") ||
          c.startsWith("thấp") ||
          c.includes("fast and efficient") ||
          c.includes("nhanh và hiệu quả")
          ? 98
          : c.includes("low") || c.includes("thấp")
            ? 85
            : 0;
      }
      if (level === "medium") {
        return c.startsWith("medium") ||
          c.startsWith("trung bình") ||
          c.includes("balanced depth") ||
          c.includes("cân bằng")
          ? 98
          : c.includes("medium") || c.includes("trung bình")
            ? 85
            : 0;
      }
      if (c.includes("xhigh") || c.includes("x-high") || c.includes("extra high")) {
        return 0;
      }
      return c.startsWith("high") ||
        c.startsWith("cao") ||
        c.includes("extra thorough") ||
        c.includes("kỹ lưỡng") ||
        c.includes("rất kỹ")
        ? 98
        : c.includes("high") || /\bcao\b/.test(c)
          ? 85
          : 0;
    };

    const picker = this.findModelPickerButton();
    if (!picker) {
      diagParts.push("picker=null");
      return {
        ok: false,
        active_model: null,
        verified_effort: null,
        picker_found: false,
        base_matched: false,
        effort_matched: false,
        diag: diagParts.join(";").slice(0, 350),
      };
    }

    const pickerTag = picker.tagName?.toLowerCase() ?? "el";
    const pickerTestId = picker.getAttribute("data-test-id") ?? "";
    const current = extractCleanButtonText(picker);
    diagParts.push(`picker=${pickerTag}[${pickerTestId}]`, `before=${current}`);

    const formatEffortName = (lvl: EffortLevel): string =>
      canonicalEffortLabel(lvl) ?? "Medium";
    const pickerHasEffort = Boolean(effort && current && parseModelEffort(current) === effort);
    let baseMatched = Boolean(current && scoreBaseCandidate(current) >= 94);
    let effortMatched = !effort || (baseMatched && pickerHasEffort);
    let verifiedEffort: string | null = effort && baseMatched && pickerHasEffort ? formatEffortName(effort) : null;

    // 0ms fast-skip: Gemini 4 picker already displays exact model + effort (e.g. "Neon Medium")!
    if (baseMatched && effortMatched) {
      diagParts.push("fast_skip=already_matched");
      return {
        ok: true,
        active_model: current,
        verified_effort: verifiedEffort,
        picker_found: true,
        base_matched: true,
        effort_matched: true,
        diag: diagParts.join(";").slice(0, 380),
      };
    }

    if (!baseMatched) {
      const options = await this.openPickerAndWaitForMenu(picker);
      const { models: extractedCatalog } = extractCatalogFromMenuItems(options, provider);
      if (extractedCatalog.length > 0) {
        discoveredModels = extractedCatalog;
      }
      const sample = options.slice(0, 6).map((o) => extractCleanButtonText(o).slice(0, 28));
      diagParts.push(`opts(${options.length})=[${sample.join("|")}]`);
      let bestOpt: HTMLElement | null = null;
      let bestScore = 0;
      let bestOptText = "";
      let posMatchedName: string | null = null;
      for (const opt of options) {
        const txt = extractCleanButtonText(opt);
        const s = scoreBaseCandidate(txt);
        if (s > bestScore) {
          bestScore = s;
          bestOpt = opt;
          bestOptText = txt;
        }
      }
      // Positional tier fallback: if Google renamed BOTH the model & subtitle (e.g. brand-new element name),
      // match via the catalog slot's semantic tier (`fast` = 1st model after Auto, `pro` = 2nd, `ultra` = 3rd)!
      if (!bestOpt && targetTier !== "custom" && extractedCatalog.length > 0) {
        const posMatch = extractedCatalog.find((m) => m.tier === targetTier && !m.locked);
        if (posMatch) {
          for (const opt of options) {
            const txt = extractCleanButtonText(opt);
            if (txt.toLowerCase().includes(posMatch.name.toLowerCase())) {
              bestOpt = opt;
              bestOptText = txt;
              bestScore = 88;
              posMatchedName = posMatch.name.toLowerCase();
              diagParts.push(`pos_tier_match=${posMatch.name}`);
              break;
            }
          }
        }
      }
      const autoOpt = options.find((opt) => {
        const txt = extractCleanButtonText(opt);
        return isAutoModelLabel(txt) && !isModelOptionLockedOrExhausted(opt, txt);
      });
      const bestLocked = bestOpt
        ? isModelOptionLockedOrExhausted(bestOpt, bestOptText)
        : false;

      if (!bestOpt || (targetTier !== "auto" && bestLocked)) {
        // Free / Quota-exhausted Fallback Layer: gracefully switch to Auto / Tự động instead of failing!
        if (targetTier !== "auto") {
          const reason = bestLocked ? "locked_or_quota_exhausted" : "model_unavailable_free_or_quota";
          diagParts.push(`fallback_auto=${reason}`);
          if (autoOpt) {
            autoOpt.click();
            await new Promise((r) => setTimeout(r, 160));
          } else {
            this.closeOpenMenuOverlays();
          }
          const fallbackModel = this.getActiveModelName() ?? "Auto";
          diagParts.push(`after=${fallbackModel}`);
          return {
            ok: true,
            active_model: isAutoModelLabel(fallbackModel) ? "Auto" : fallbackModel,
            verified_effort: null,
            picker_found: true,
            base_matched: false,
            effort_matched: false,
            downgraded_to_auto: true,
            fallback_reason: reason,
            discovered_models: discoveredModels,
            diag: diagParts.join(";").slice(0, 380),
          };
        }
        diagParts.push(`base=false/none`, this.buildOverlayDiag(picker), `after=${this.getActiveModelName()}`);
        return {
          ok: false,
          active_model: this.getActiveModelName(),
          verified_effort: null,
          picker_found: true,
          base_matched: false,
          effort_matched: false,
          discovered_models: discoveredModels,
          diag: diagParts.join(";").slice(0, 380),
        };
      }
      const verifyActiveBase = (candidateName: string | null): boolean => {
        if (!candidateName) return false;
        const cLow = candidateName.toLowerCase();
        if (posMatchedName && cLow.includes(posMatchedName)) {
          return true;
        }
        if (targetTier !== "custom") {
          return resolveSemanticTier(cLow) === targetTier;
        }
        return Boolean(cleanBaseTarget && cLow.includes(cleanBaseTarget));
      };

      this.triggerUserClick(bestOpt);
      diagParts.push(`baseClick=${bestOptText.slice(0, 28)}`);
      let postClickModel: string | null = null;
      const baseDeadline = Date.now() + 480;
      while (Date.now() < baseDeadline) {
        await new Promise((r) => setTimeout(r, 80));
        postClickModel = this.getActiveModelName();
        if (targetTier !== "auto" && postClickModel && isAutoModelLabel(postClickModel)) {
          break;
        }
        if (verifyActiveBase(postClickModel)) {
          break;
        }
      }

      // Post-click verification: detect if Gemini automatically forced a free/exhausted account back to Auto / Tự động
      if (targetTier !== "auto" && postClickModel && isAutoModelLabel(postClickModel)) {
        diagParts.push(`downgraded_post_click=${postClickModel}`);
        return {
          ok: true,
          active_model: "Auto",
          verified_effort: null,
          picker_found: true,
          base_matched: false,
          effort_matched: false,
          downgraded_to_auto: true,
          fallback_reason: "forced_to_auto_by_gemini",
          discovered_models: discoveredModels,
          diag: diagParts.join(";").slice(0, 380),
        };
      }

      // If Angular Material menu swallowed click 1 (e.g. picker stayed on Neon when Helium was clicked), retry once
      if (!verifyActiveBase(postClickModel)) {
        const retryPicker = this.findModelPickerButton() ?? picker;
        const retryOpts = await this.openPickerAndWaitForMenu(retryPicker);
        const retryOpt =
          retryOpts.find((o) => scoreBaseCandidate(extractCleanButtonText(o)) >= 90) ?? null;
        if (retryOpt) {
          this.triggerUserClick(retryOpt);
          const dl2 = Date.now() + 420;
          while (Date.now() < dl2) {
            await new Promise((r) => setTimeout(r, 80));
            postClickModel = this.getActiveModelName();
            if (verifyActiveBase(postClickModel)) break;
          }
        }
      }

      baseMatched = verifyActiveBase(postClickModel);
      diagParts.push(`base=${baseMatched}/${postClickModel ?? "null"}`);
    } else {
      diagParts.push("base=already");
    }

    // Step 2: Select Thinking level if requested and not already matched on picker
    if (effort && !effortMatched) {
      const formatEffort = (lvl: EffortLevel): string =>
        canonicalEffortLabel(lvl) ?? "Medium";

      const matchesEffortWord = (txt: string, lvl: EffortLevel): boolean =>
        parseModelEffort(txt) === lvl;

      const afterBaseText = (this.getActiveModelName() ?? current).toLowerCase();
      const afterBaseTier = resolveSemanticTier(afterBaseText);
      if (
        (baseMatched || targetTier === "custom" || afterBaseTier === targetTier) &&
        matchesEffortWord(afterBaseText, effort)
      ) {
        verifiedEffort = formatEffort(effort);
        effortMatched = true;
        diagParts.push(`effort=already/${verifiedEffort}`);
      } else {
        const findThinkingItem = (items: HTMLElement[]): HTMLElement | undefined =>
          items.find((el) => {
            const txt = extractCleanButtonText(el).toLowerCase();
            if (
              !txt ||
              txt.includes("hydrogen") ||
              txt.includes("helium") ||
              txt.includes("neon") ||
              txt.includes("carbon") ||
              txt.includes("auto") ||
              txt.includes("tải tệp") ||
              txt.includes("upload")
            ) {
              return false;
            }
            return THINKING_MENU_RE.test(txt);
          });

        let menuItems = this.findMenuOptionItems();
        let thinkingItem = findThinkingItem(menuItems);

        if (!thinkingItem) {
          const p2 = this.findModelPickerButton() ?? picker;
          menuItems = await this.openPickerAndWaitForMenu(p2);
          thinkingItem = findThinkingItem(menuItems);
        }

        if (thinkingItem) {
          const thinkingText = extractCleanButtonText(thinkingItem);
          diagParts.push(`thinkingFound=true(${thinkingText.slice(0, 28)})`);
          const thinkingLower = thinkingText.toLowerCase();
          if (matchesEffortWord(thinkingLower, effort)) {
            this.closeOpenMenuOverlays();
            verifiedEffort = formatEffort(effort);
            effortMatched = true;
            diagParts.push(`effort=already/${verifiedEffort}`);
          } else {
            const pollEffort = async (maxMs: number): Promise<HTMLElement | null> => {
              const dl = Date.now() + maxMs;
              while (Date.now() < dl) {
                const hit = this.findBestEffortOption(
                  this.findMenuOptionItems(),
                  effort,
                  scoreEffortCandidate
                );
                if (hit) return hit;
                await new Promise((r) => setTimeout(r, 65));
              }
              return this.findBestEffortOption(
                this.findMenuOptionItems(),
                effort,
                scoreEffortCandidate
              );
            };

            let effortOpt = this.findBestEffortOption(
              this.findMenuOptionItems(),
              effort,
              scoreEffortCandidate
            );
            if (!effortOpt) {
              const win = this.doc.defaultView as (Window & typeof globalThis) | null;
              const MouseEv =
                win?.MouseEvent ??
                (globalThis as unknown as { MouseEvent?: typeof MouseEvent }).MouseEvent ??
                win?.Event ??
                globalThis.Event;
              for (const evName of ["pointerenter", "mouseenter", "mouseover"]) {
                try {
                  thinkingItem.dispatchEvent(new MouseEv(evName, { bubbles: true }));
                } catch {
                  // ignore synthetic event dispatch errors
                }
              }
              thinkingItem.click();
              effortOpt = await pollEffort(900);
              if (!effortOpt) {
                const subItems = this.findMenuOptionItems();
                const subSample = subItems
                  .slice(0, 5)
                  .map((o) => extractCleanButtonText(o).slice(0, 24));
                diagParts.push(`subOpts1(${subItems.length})=[${subSample.join("|")}]`);
              }
            }
            if (!effortOpt) {
              this.triggerUserClick(thinkingItem);
              effortOpt = await pollEffort(700);
              if (!effortOpt) {
                const subItems2 = this.findMenuOptionItems();
                const subSample = subItems2
                  .slice(0, 5)
                  .map((o) => extractCleanButtonText(o).slice(0, 24));
                diagParts.push(`subOpts2(${subItems2.length})=[${subSample.join("|")}]`);
              }
            }
            if (effortOpt) {
              const effText = extractCleanButtonText(effortOpt);
              this.triggerUserClick(effortOpt);
              const effDl = Date.now() + 360;
              while (Date.now() < effDl) {
                await new Promise((r) => setTimeout(r, 70));
                const curEff = parseModelEffort(this.getActiveModelName());
                if (curEff === effort) break;
              }
              verifiedEffort = formatEffort(effort);
              effortMatched = true;
              diagParts.push(`effort=true/${effText.slice(0, 24)}`);
            } else {
              diagParts.push("effort=false/none", this.buildOverlayDiag(picker));
            }
          }
        } else {
          const sample2 = menuItems.slice(0, 5).map((o) => extractCleanButtonText(o).slice(0, 24));
          diagParts.push(
            `thinkingFound=false(${menuItems.length}:[${sample2.join("|")}])`,
            this.buildOverlayDiag(picker)
          );
        }
      }
    }

    // Ensure no lingering CDK menu backdrop blocks subsequent composer/Send clicks
    if (this.doc.querySelector(".cdk-overlay-backdrop")) {
      this.closeOpenMenuOverlays();
    }

    const afterModel = this.getActiveModelName();
    diagParts.push(`after=${afterModel}`);

    return {
      ok: baseMatched && (!effort || effortMatched),
      active_model: afterModel,
      verified_effort: verifiedEffort,
      picker_found: true,
      base_matched: baseMatched,
      effort_matched: effortMatched,
      discovered_models: discoveredModels,
      diag: diagParts.join(";").slice(0, 380),
    };
  }

  private closeOpenMenuOverlays(): void {
    try {
      const win = this.doc.defaultView as (Window & typeof globalThis) | null;
      const KeyEv =
        win?.KeyboardEvent ??
        (globalThis as unknown as { KeyboardEvent?: typeof KeyboardEvent }).KeyboardEvent ??
        win?.Event ??
        globalThis.Event;
      this.doc.dispatchEvent(
        new KeyEv("keydown", { key: "Escape", code: "Escape", bubbles: true })
      );
      const backdrop = this.doc.querySelector<HTMLElement>(".cdk-overlay-backdrop");
      if (backdrop) {
        backdrop.click();
      }
    } catch {
      // ignore overlay cleanup error
    }
  }

  private findBestEffortOption(
    options: HTMLElement[],
    effort: EffortLevel,
    scorer: (c: string, lvl: EffortLevel) => number
  ): HTMLElement | null {
    let best: HTMLElement | null = null;
    let bestScore = 0;
    for (const opt of options) {
      const txt = extractCleanButtonText(opt);
      const s = scorer(txt, effort);
      if (s > bestScore) {
        bestScore = s;
        best = opt;
      }
    }
    return best;
  }

  public checkDomHealth(): DomHealthReport {
    const hasInput = this.getInputElement() !== null;
    const hasSubmitOrStop = this.getSubmitButton() !== null || this.isStreaming();
    const hasResponseContainer =
      this.queryFirst<HTMLElement>(this.profile.responseContainerSelector) !== null;
    const hasFileOrDrop =
      this.getFileInput() !== null || this.getDropZone() !== null || hasInput;
    const hasNewChat = this.queryFirst<HTMLElement>(this.profile.newChatButtonSelector) !== null;

    const checked_anchors: Record<string, boolean> = {
      input: hasInput,
      submit_or_stop: hasSubmitOrStop,
      response_container: hasResponseContainer,
      file_upload_or_paste: hasFileOrDrop,
      new_chat: hasNewChat,
    };

    const missing_anchors: string[] = [];
    for (const [key, ok] of Object.entries(checked_anchors)) {
      // new_chat, submit_or_stop, and response_container are advisory on fresh empty Gemini 4 chats
      // (Send mounts after text input; chat-history/main mounts after first message). Only `input` is mandatory!
      if (!ok && key !== "new_chat" && key !== "submit_or_stop" && key !== "response_container") {
        missing_anchors.push(key);
      }
    }

    return {
      ok: missing_anchors.length === 0,
      missing_anchors,
      checked_anchors,
    };
  }

  public detectAlertCondition(): AlertCondition | null {
    const captchaEl = this.queryFirst(this.profile.captchaSelector);
    if (captchaEl) {
      return {
        reason: "NEEDS_HUMAN",
        detail: "Human verification / CAPTCHA / Turnstile challenge detected in DOM",
      };
    }

    const sessionEl = this.queryFirst(this.profile.sessionExpiredSelector);
    if (sessionEl) {
      return {
        reason: "SESSION_EXPIRED",
        detail: "Session expired / authentication prompt detected in DOM",
      };
    }

    const rateEl = this.queryFirst(this.profile.rateLimitSelector);
    if (rateEl) {
      return {
        reason: "RATE_LIMITED",
        detail: "Rate limit banner detected in DOM",
      };
    }

    // Only inspect dedicated alert banners/dialogs/overlays — NEVER scan assistant code responses!
    const banners = this.doc.querySelectorAll<HTMLElement>(this.profile.alertBannerSelector);
    for (const banner of banners) {
      const txt = (banner.textContent ?? "").toLowerCase();
      if (txt.includes("verify you are human") || txt.includes("cf-turnstile")) {
        return {
          reason: "NEEDS_HUMAN",
          detail: "Human verification banner detected",
        };
      }
      if (txt.includes("too many requests") || txt.includes("rate limit exceeded")) {
        return {
          reason: "RATE_LIMITED",
          detail: "Rate limit banner detected",
        };
      }
      if (txt.includes("sign in") || txt.includes("đăng nhập") || txt.includes("session expired")) {
        return {
          reason: "SESSION_EXPIRED",
          detail: "Authentication dialog detected",
        };
      }
    }

    return null;
  }

  private queryFirst<T extends Element>(selectorList: string): T | null {
    if (!selectorList.trim()) return null;
    try {
      return this.doc.querySelector<T>(selectorList);
    } catch {
      // Fallback per-selector if one CSS selector isn't supported by an older DOM implementation
      for (const s of selectorList.split(",")) {
        const trimmed = s.trim();
        if (!trimmed) continue;
        try {
          const hit = this.doc.querySelector<T>(trimmed);
          if (hit) return hit;
        } catch {
          // ignore invalid individual selector
        }
      }
      return null;
    }
  }
}

export function extractResponsePreservingCode(root: HTMLElement): string {
  const TEXT_NODE = 3;
  const ELEMENT_NODE = 1;
  const SKIP_TAGS = new Set([
    "BUTTON",
    "MAT-ICON",
    "SVG",
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TIME",
    "MATH",
    "ANNOTATION",
    "MODEL-THOUGHTS",
    "THOUGHTS-CONTAINER",
    "MESSAGE-ACTIONS",
    "TTS-CONTROL",
    "RESPONSE-FOOTER",
  ]);
  const KNOWN_CODE_LANG_RE =
    /^(?:plaintext|text|txt|lua|luau|json|jsonc|javascript|js|jsx|typescript|ts|tsx|python|py|rust|rs|go|golang|java|kotlin|swift|c|cpp|c\+\+|csharp|c#|cs|bash|sh|shell|zsh|powershell|ps1|cmd|bat|html|htm|css|scss|less|xml|svg|yaml|yml|toml|ini|sql|graphql|markdown|md|diff|dockerfile|docker|makefile|cmake|nginx|http|regex|protobuf|proto|ruby|rb|php|perl|r|dart|elixir|haskell|scala|zig|nim|solidity|glsl|hlsl|wgsl|csv|tsv)$/i;
  const CODE_SNIPPET_LABEL_RE = /^(?:code\s*snippet|đoạn\s*mã|snippet)$/i;

  // Prefer the longest non-empty inner message-content / markdown body (never lock onto an empty skeleton placeholder!)
  const innerPanels = Array.from(
    root.querySelectorAll<HTMLElement>(
      'message-content, .model-response-text, .markdown-main-panel, [data-testid="assistant-message"], .font-claude-response, .font-claude-message, .ds-markdown'
    )
  ).filter((el) => !el.closest("model-thoughts, thoughts-container, response-thoughts"));
  let contentRoot: HTMLElement = root;
  let bestPanelLen = 0;
  for (const panel of innerPanels) {
    const len = (panel.textContent ?? "").trim().length;
    if (len > bestPanelLen) {
      bestPanelLen = len;
      contentRoot = panel;
    }
  }

  const isSkippedEl = (el: HTMLElement): boolean => {
    const tag = el.tagName?.toUpperCase() ?? "";
    if (SKIP_TAGS.has(tag)) return true;
    if (el.getAttribute("aria-hidden") === "true") return true;
    const testId = (el.getAttribute("data-testid") ?? "").toLowerCase();
    if (testId.includes("timestamp")) return true;
    const cls = typeof el.className === "string" ? el.className : "";
    if (
      /\b(sr-only|visually-hidden|ds-think-content|thinking-content|code-block-decoration|katex-mathml|buttons|action-buttons|response-footer|thought-header|copy-button|feedback-buttons)\b/i.test(
        cls
      )
    ) {
      return true;
    }
    return false;
  };

  const hasBlindboxTag = (s: string): boolean => /<\/?blindbox_/i.test(s);

  const getNonButtonText = (el: HTMLElement): string => {
    let txt = "";
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === TEXT_NODE) {
        txt += child.textContent ?? "";
      } else if (child.nodeType === ELEMENT_NODE) {
        const ce = child as HTMLElement;
        const ctag = ce.tagName?.toUpperCase() ?? "";
        if (ctag === "BUTTON" || ctag === "SVG" || ctag === "MAT-ICON") continue;
        txt += getNonButtonText(ce);
      }
    }
    return txt;
  };

  // Detect Gemini 4 React/StyleX code-block header bars (e.g. `<div><span>Code snippet</span><button>Copy</button></div>`)
  const inspectCodeBlockHeader = (el: HTMLElement): { isHeader: boolean; lang: string } => {
    const tag = el.tagName?.toUpperCase() ?? "";
    if (tag !== "DIV" && tag !== "HEADER" && tag !== "SECTION") {
      return { isHeader: false, lang: "" };
    }
    if (el.querySelector("pre, table, p, ul, ol, h1, h2, h3, h4, h5, h6")) {
      return { isHeader: false, lang: "" };
    }
    const nextSib = el.nextElementSibling as HTMLElement | null;
    const precedesPre =
      Boolean(nextSib) &&
      (nextSib!.tagName?.toUpperCase() === "PRE" || Boolean(nextSib!.querySelector("pre")));
    if (!precedesPre) {
      return { isHeader: false, lang: "" };
    }
    const cleaned = getNonButtonText(el)
      .replace(/\b(copy code|sao chép mã|copied|đã sao chép|copy|sao chép)\b/gi, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned || CODE_SNIPPET_LABEL_RE.test(cleaned)) {
      return { isHeader: true, lang: "" };
    }
    if (KNOWN_CODE_LANG_RE.test(cleaned)) {
      return { isHeader: true, lang: cleaned.toLowerCase() };
    }
    return { isHeader: false, lang: "" };
  };

  const detectCodeLang = (preEl: HTMLElement, codeEl: HTMLElement | null): string => {
    const cls = `${codeEl?.className ?? ""} ${preEl.className ?? ""}`;
    const m = cls.match(/language-([a-zA-Z0-9_+#.-]+)/);
    if (m) return m[1];
    const dec = preEl.parentElement?.querySelector?.(".code-block-decoration span, .code-block-decoration");
    const decTxt = (dec?.textContent ?? "")
      .replace(/\b(copy code|sao chép mã|copied|đã sao chép|copy|sao chép)\b/gi, "")
      .trim();
    if (decTxt && KNOWN_CODE_LANG_RE.test(decTxt)) {
      return decTxt.toLowerCase();
    }
    const prevSib = preEl.previousElementSibling as HTMLElement | null;
    if (prevSib) {
      const hdr = inspectCodeBlockHeader(prevSib);
      if (hdr.isHeader && hdr.lang) return hdr.lang;
    }
    const parentPrev = preEl.parentElement?.previousElementSibling as HTMLElement | null;
    if (parentPrev) {
      const hdr = inspectCodeBlockHeader(parentPrev);
      if (hdr.isHeader && hdr.lang) return hdr.lang;
    }
    return "";
  };

  let out = "";
  const ensureNewline = (count = 1): void => {
    if (out.length === 0) return;
    let trailing = 0;
    for (let i = out.length - 1; i >= 0 && out[i] === "\n"; i--) trailing++;
    while (trailing < count) {
      out += "\n";
      trailing++;
    }
  };

  const walk = (
    node: Node,
    listCtx?: { ordered: boolean; index: number },
    inListItem = false,
    listDepth = 0
  ): void => {
    if (node.nodeType === TEXT_NODE) {
      const raw = node.textContent ?? "";
      // Preserve intentional newlines in raw text nodes (used by plain-text/jsdom tests) while collapsing pure indentation noise
      if (raw.includes("\n") && raw.trim() === "") {
        return;
      }
      out += raw;
      return;
    }
    if (node.nodeType !== ELEMENT_NODE) return;

    const el = node as HTMLElement;
    if (isSkippedEl(el)) return;
    const tag = el.tagName?.toUpperCase() ?? "";
    const cls = typeof el.className === "string" ? el.className : "";

    // KaTeX / Math blocks: extract single LaTeX source from <annotation> instead of duplicating visual + MathML text
    if (/\b(katex|math-inline|math-block)\b/i.test(cls)) {
      const ann = el.querySelector('annotation[encoding="application/x-tex"], annotation');
      const tex = (ann?.textContent ?? "").trim();
      if (tex) {
        const isDisplay =
          /\b(katex-display|math-block)\b/i.test(cls) ||
          Boolean(el.closest?.(".katex-display, .math-block"));
        if (isDisplay) {
          ensureNewline(2);
          out += `$$\n${tex}\n$$`;
          ensureNewline(2);
        } else {
          out += `$${tex}$`;
        }
        return;
      }
    }

    // Skip Gemini 4 React code-block header toolbars ("Code snippet", "Plaintext", "Lua", Copy button)
    if (inspectCodeBlockHeader(el).isHeader) {
      return;
    }

    // Preserve HTML5 <search> and custom <replace> protocol tags when Gemini renders <file_patch> outside code fences
    if (tag === "SEARCH" || tag === "REPLACE") {
      const lowerTag = tag.toLowerCase();
      ensureNewline(1);
      out += `<${lowerTag}>\n`;
      for (const child of Array.from(el.childNodes)) {
        walk(child, undefined, false, listDepth);
      }
      ensureNewline(1);
      out += `</${lowerTag}>\n`;
      return;
    }

    if (tag === "BR") {
      out += "\n";
      return;
    }

    if (tag === "HR") {
      ensureNewline(2);
      out += "---\n\n";
      return;
    }

    if (tag === "PRE") {
      const codeEl = el.querySelector<HTMLElement>("code");
      const rawCode = ((codeEl ? codeEl.textContent : el.textContent) ?? "").replace(/\r\n/g, "\n");
      const openCrudTag = (() => {
        const lastOpen = Math.max(
          out.lastIndexOf("<file_write"),
          out.lastIndexOf("<file_patch"),
          out.lastIndexOf("<replace_lines")
        );
        if (lastOpen === -1) return false;
        const lastClose = Math.max(
          out.lastIndexOf("</file_write>"),
          out.lastIndexOf("</file_patch>"),
          out.lastIndexOf("</replace_lines>")
        );
        return lastOpen > lastClose;
      })();
      ensureNewline(1);
      if (hasBlindboxTag(rawCode) || rawCode.trimStart().startsWith("```")) {
        out += rawCode;
      } else if (openCrudTag) {
        // v3.7.3: Never inject stray ``` fences inside an open <file_write>/<file_patch>!
        // If a web Markdown renderer turned 4-space indented code (e.g. Python class methods)
        // into an un-languaged <pre><code> block, restore the 4-space indentation verbatim.
        const lang = detectCodeLang(el, codeEl);
        const body = rawCode.replace(/\n$/, "");
        if (!lang) {
          out += body
            .split("\n")
            .map((line) => (line.length > 0 ? `    ${line}` : line))
            .join("\n");
        } else {
          out += body;
        }
      } else {
        const lang = detectCodeLang(el, codeEl);
        out += `\`\`\`${lang}\n${rawCode.replace(/\n$/, "")}\n\`\`\``;
      }
      ensureNewline(2);
      return;
    }

    if (tag === "CODE") {
      let txt = el.textContent ?? "";
      if (!txt) return;
      // Unwrap auto-linkified duplicate markdown URLs like `[https://...](https://...)`
      const dupUrl = txt.match(/^\[(https?:\/\/[^\s\]]+)\]\(\1\)$/);
      if (dupUrl) {
        txt = dupUrl[1];
      }
      if (hasBlindboxTag(txt) || txt.includes("\n")) {
        out += txt;
      } else {
        out += `\`${txt}\``;
      }
      return;
    }

    if (tag === "STRONG" || tag === "B") {
      const startLen = out.length;
      for (const child of Array.from(el.childNodes)) {
        walk(child, listCtx, inListItem, listDepth);
      }
      const inner = out.slice(startLen);
      const lead = inner.match(/^[ \t]*/)?.[0] ?? "";
      const trail = inner.match(/[ \t]*$/)?.[0] ?? "";
      const core = inner.slice(lead.length, inner.length - trail.length);
      if (core && !hasBlindboxTag(core) && !core.includes("\n")) {
        const inOpenCrud = (() => {
          const lastOpen = Math.max(
            out.lastIndexOf("<file_write"),
            out.lastIndexOf("<file_patch"),
            out.lastIndexOf("<replace_lines")
          );
          if (lastOpen === -1) return false;
          const lastClose = Math.max(
            out.lastIndexOf("</file_write>"),
            out.lastIndexOf("</file_patch>"),
            out.lastIndexOf("</replace_lines>")
          );
          return lastOpen > lastClose;
        })();
        const isDunderIdent =
          /^(?:file|name|main|init|new|del|repr|str|bytes|format|eq|ne|lt|le|gt|ge|hash|bool|len|iter|next|getitem|setitem|delitem|contains|call|enter|exit|aenter|aexit|doc|dict|class|slots|all|version|path|package|spec|module|qualname|annotations|future|builtins|debug)$/.test(
            core
          );
        if (inOpenCrud && isDunderIdent) {
          out = out.slice(0, startLen) + `${lead}__${core}__${trail}`;
        } else {
          out = out.slice(0, startLen) + `${lead}**${core}**${trail}`;
        }
      }
      return;
    }

    if (tag === "H1" || tag === "H2" || tag === "H3" || tag === "H4" || tag === "H5" || tag === "H6") {
      const lvl = Number(tag[1]);
      ensureNewline(2);
      out += "#".repeat(lvl) + " ";
      for (const child of Array.from(el.childNodes)) walk(child, undefined, false, listDepth);
      ensureNewline(2);
      return;
    }

    if (tag === "UL" || tag === "OL") {
      const nextDepth = inListItem ? listDepth + 1 : listDepth;
      ensureNewline(1);
      let idx = 1;
      for (const child of Array.from(el.childNodes)) {
        if (child.nodeType === ELEMENT_NODE && (child as HTMLElement).tagName?.toUpperCase() === "LI") {
          walk(child, { ordered: tag === "OL", index: idx++ }, false, nextDepth);
        } else {
          walk(child, undefined, inListItem, nextDepth);
        }
      }
      ensureNewline(inListItem ? 1 : 2);
      return;
    }

    if (tag === "LI") {
      ensureNewline(1);
      const indent = "  ".repeat(listDepth);
      const prefix = listCtx?.ordered ? `${indent}${listCtx.index}. ` : `${indent}- `;
      const bodyStart = out.length;
      let firstP = true;
      for (const child of Array.from(el.childNodes)) {
        if (
          child.nodeType === ELEMENT_NODE &&
          (child as HTMLElement).tagName?.toUpperCase() === "P"
        ) {
          if (!firstP) ensureNewline(1);
          firstP = false;
          for (const grand of Array.from(child.childNodes)) {
            walk(grand, undefined, true, listDepth);
          }
        } else {
          walk(child, undefined, true, listDepth);
        }
      }
      let body = out.slice(bodyStart);
      out = out.slice(0, bodyStart);
      body = body.replace(/^[ \t\n]+/, "").replace(/\n+$/, "");
      // Strip duplicate visual marker rendered by Gemini 4 React UI inside <li> (e.g. `1.\n\nText`)
      if (listCtx?.ordered) {
        body = body
          .replace(/^\d+[.)][ \t]*(?:\n[ \t]*)+/, "")
          .replace(new RegExp(`^${listCtx.index}\\.[ \\t]+`), "");
      } else {
        body = body.replace(/^[•▪◦‣–—-][ \t]*(?:\n[ \t]*)+/, "");
      }
      out += `${prefix}${body}\n`;
      return;
    }

    if (tag === "TABLE") {
      const rows = Array.from(el.querySelectorAll("tr"));
      const parsedRows: string[][] = [];
      for (const row of rows) {
        const cells = Array.from(row.querySelectorAll("th, td")).map((c) =>
          (c.textContent ?? "").replace(/\s+/g, " ").trim().replace(/\|/g, "\\|")
        );
        if (cells.length === 0 || cells.every((c) => c.length === 0)) continue;
        parsedRows.push(cells);
      }
      if (parsedRows.length === 0) return;
      ensureNewline(2);
      let headerDone = false;
      for (const cells of parsedRows) {
        out += `| ${cells.join(" | ")} |\n`;
        if (!headerDone) {
          out += `| ${cells.map(() => "---").join(" | ")} |\n`;
          headerDone = true;
        }
      }
      ensureNewline(2);
      return;
    }

    if (tag === "BLOCKQUOTE") {
      ensureNewline(2);
      const bqStart = out.length;
      for (const child of Array.from(el.childNodes)) {
        walk(child, undefined, false, listDepth);
      }
      const inner = out.slice(bqStart).trim();
      out = out.slice(0, bqStart);
      if (inner) {
        const quoted = inner
          .split("\n")
          .map((line) => (line.trim().length > 0 ? `> ${line}` : ">"))
          .join("\n");
        out += quoted;
        ensureNewline(2);
      }
      return;
    }

    if (tag === "P") {
      if (!inListItem) {
        ensureNewline(2);
      } else if (out.length > 0 && !out.endsWith("\n")) {
        ensureNewline(1);
      }
      for (const child of Array.from(el.childNodes)) {
        walk(child, undefined, inListItem, listDepth);
      }
      ensureNewline(inListItem ? 1 : 2);
      return;
    }

    // Generic container (DIV, SECTION, ARTICLE, SPAN, custom Angular/React tags):
    // Preserve `inListItem` and `listDepth` so React wrapper <div>s inside <li> never inject blank lines!
    const isGenericBlock = tag === "DIV" || tag === "SECTION" || tag === "ARTICLE";
    const hasBlockChildren =
      isGenericBlock &&
      Array.from(el.children).some((c) =>
        ["P", "DIV", "PRE", "UL", "OL", "H1", "H2", "H3", "H4", "H5", "H6", "TABLE", "BLOCKQUOTE"].includes(
          c.tagName?.toUpperCase() ?? ""
        )
      );

    if (isGenericBlock && !hasBlockChildren && !inListItem) {
      ensureNewline(1);
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child, listCtx, inListItem, listDepth);
    }
    if (isGenericBlock && !hasBlockChildren) {
      ensureNewline(1);
    }
  };

  walk(contentRoot);
  const stripProviderUiArtifacts = (txt: string): string => {
    const isClaudeSurface = Boolean(
      root.ownerDocument?.location?.href?.includes("claude.ai") ||
        root.matches?.('[data-testid="assistant-message"], .font-claude-response, .font-claude-message') ||
        root.querySelector?.('[data-testid="assistant-message"], .font-claude-response, .font-claude-message')
    );
    if (!isClaudeSurface) return txt;
    return txt
      .replace(/^(?:#{1,6}\s*)?Claude responded:[^\n]*\n+/i, "")
      .replace(/(?:\s*\b\d{1,2}:\d{2}\s*(?:AM|PM)){1,2}\s*$/i, "")
      .trim();
  };
  const normalized = stripProviderUiArtifacts(normalizeExtractedMarkdown(out));
  if (!normalized) {
    const rawText = stripProviderUiArtifacts(
      (
        (contentRoot as HTMLElement & { innerText?: string }).innerText ??
        contentRoot.textContent ??
        root.textContent ??
        ""
      ).trim()
    );
    if (rawText) {
      return rawText;
    }
  }
  return normalized;
}

export function normalizeExtractedMarkdown(raw: string): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const outLines: string[] = [];
  let inFence = false;
  const CODE_SNIPPET_LINE_RE = /^(?:code\s*snippet|đoạn\s*mã|snippet)$/i;
  const LANG_HEADER_LINE_RE =
    /^(plaintext|text|txt|lua|luau|json|jsonc|javascript|js|jsx|typescript|ts|tsx|python|py|rust|rs|go|golang|java|kotlin|swift|c|cpp|c\+\+|csharp|c#|cs|bash|sh|shell|zsh|powershell|ps1|cmd|bat|html|htm|css|scss|less|xml|svg|yaml|yml|toml|ini|sql|graphql|markdown|md|diff|dockerfile|docker|makefile|cmake|nginx|http|regex|protobuf|proto|ruby|rb|php|perl|r|dart|elixir|haskell|scala|zig|nim|solidity|glsl|hlsl|wgsl|csv|tsv)$/i;

  const cleanInlineMarkdownLine = (line: string): string => {
    let s = line;
    // Unwrap auto-linkified URLs inside backticks: `[https://x](https://x)` -> `https://x`,
    // and `[google.com/generate_204](https://google.com/generate_204)` -> `[google.com/generate_204](https://google.com/generate_204)`
    s = s.replace(/`\[(https?:\/\/[^\s\]]+)\]\(\1\)`/g, "`$1`");
    s = s.replace(/`\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)`/g, "[$1]($2)");
    // Merge Gemini 4 fragmented bold spans (`**Roblox**** —**** Blox**` -> `**Roblox — Blox**`)
    // and bold runs split around inline code (`**Cơ chế (**`_G`**)**` -> `**Cơ chế (`_G`)**`)
    for (let pass = 0; pass < 4; pass++) {
      const prev = s;
      s = s.replace(/(?<=\S)\*\*([ \t]*)\*\*(?=\S)/g, "$1");
      s = s.replace(/(?<=\S)\*\*([ \t]*`[^`\n]+`[ \t]*)\*\*(?=\S)/g, "$1");
      if (s === prev) break;
    }
    return s;
  };

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const trimmed = line.trim();

    if (/^```/.test(trimmed)) {
      if (!inFence) {
        // Check if previous non-empty emitted line was a leaked code-block header ("Code snippet" or "Plaintext")
        if (outLines.length > 0) {
          let prevIdx = outLines.length - 1;
          while (prevIdx >= 0 && outLines[prevIdx].trim() === "") prevIdx--;
          if (prevIdx >= 0) {
            const prevTrim = outLines[prevIdx].trim();
            if (CODE_SNIPPET_LINE_RE.test(prevTrim)) {
              outLines.splice(prevIdx, outLines.length - prevIdx);
            } else if (trimmed === "```" && LANG_HEADER_LINE_RE.test(prevTrim)) {
              outLines.splice(prevIdx, outLines.length - prevIdx);
              line = "```" + prevTrim.toLowerCase();
            }
          }
        }
        inFence = true;
      } else {
        inFence = false;
      }
      outLines.push(line);
      continue;
    }

    outLines.push(inFence ? line : cleanInlineMarkdownLine(line));
  }

  // Remove any stray empty/lone pipe lines (e.g. "|" emitted after closing an HTML table)
  while (outLines.length > 0 && /^\|?\s*\|?$/.test(outLines[outLines.length - 1].trim())) {
    if (outLines[outLines.length - 1].trim() === "" || outLines[outLines.length - 1].trim() === "|") {
      outLines.pop();
    } else {
      break;
    }
  }

  return outLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
